'use strict';

// 받아쓰기 흐름의 규칙 부분. 맥 Transcriber.swift(+ Notes.sanitize, AppState.languageCode) 이식.
//
// 1.4.0 (맥과 같다): Groq 무료 한도가 모델마다 하루 100번·분당 10번으로 줄어, 발화(6~12초)를 1분 안쪽 묶음으로 모아
// 소리를 이어 붙인 WAV 한 개로 보낸다 (요청 시간당 약 60번, 예전 300~500번). 묶음은 순서대로 하나씩 보낸다
// (앞 묶음 글이 다음 prompt). 응답 구간(segments)을 가운데 시각으로 발화에 되돌려 발화마다 한 줄 — 줄 나눔·녹음 위치는 예전과 같다.
// 결과를 다듬어 줄로 쌓고, 한국어가 아니면 밀린 줄을 묶어서 번역한다.
// 캡처 켜고 끄기·저장 파일·화면은 여기 없다. 바깥에서 이벤트를 받아 붙인다 (뒤 인자 s = 그 줄의 세션 상태 { id, entries, times }):
//   entry(줄, s) · translated(줄, s) · gap(끊김 줄, s) · failure(오류 글 또는 null) · notice(알림 글)
//   inflight(보내 놓고 기다리는 수) · times([[시작, 끝]...], s) (.times.json 용)
// 정지 뒤에 마지막 묶음 글이 늦게 올 수 있다. 그사이 새 녹음을 시작해도 그 글은 원래 세션(s)으로 간다.
// ('error' 는 EventEmitter 에서 듣는 쪽이 없으면 던져지므로 'failure' 라는 이름을 쓴다)

const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const Hallucination = require('./hallucination');
const { encodeWav } = require('./wav');
const { isLetterOrNumber, graphemes, trimWs } = require('./text');
const log = require('./applog');

const TRANSLATE_BATCH = 10;
const BATCH_SECONDS = 60; // 묶음: 첫 발화 시작 ~ 마지막 발화 끝이 이것을 넘지 않게, 첫 발화가 들어오고 이만큼 지나면 보낸다
const SAMPLE_RATE = 16000;
const SLOW_MS = 8000; // 이보다 오래 걸린 묶음만 기록 (매 묶음 남기지 않는다)

const LANGUAGES = Object.freeze([
  Object.freeze({ label: '한국어', code: 'ko' }),
  Object.freeze({ label: 'English', code: 'en' }),
  Object.freeze({ label: '日本語', code: 'ja' }),
]);

function languageCode(label) {
  return LANGUAGES.find((l) => l.label === label)?.code ?? 'ko';
}

const MESSAGES = Object.freeze({
  noKey: 'Groq API 키가 없습니다. 설정에서 키를 입력하세요.',
  reconnectFailed: '소리 캡처를 다시 붙이지 못했습니다. 받아쓰기를 다시 시작하세요.',
});

/** Whisper 가 같은 구절을 반복 생성하는 환각을 잘라낸다 (KMP 로 주기 검출). 맥 Notes.sanitize */
function sanitize(text) {
  // Swift split(separator: " ") 은 빈 조각을 버린다
  const words = String(text).split(' ').filter((w) => w.length > 0);
  const n = words.length;
  if (n < 4) return trimWs(text);
  const norm = words.map((w) => graphemes(w).filter(isLetterOrNumber).join('').toLowerCase());
  const f = new Array(n).fill(0);
  let k = 0;
  for (let i = 1; i < n; i++) {
    while (k > 0 && norm[k] !== norm[i]) k = f[k - 1];
    if (norm[k] === norm[i]) k += 1;
    f[i] = k;
  }
  const period = n - f[n - 1];
  if (period < n && n % period === 0 && n / period >= 3) {
    let s = words.slice(0, period).join(' ');
    while (s.endsWith(',')) s = s.slice(0, -1);
    return trimWs(s);
  }
  return trimWs(text);
}

const pad = (v) => String(v).padStart(2, '0');

/** Notes.timestamp: HH:mm:ss (내 컴퓨터 시각) */
function timestamp(d = new Date()) {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 기록에 남기는 끊김 표시 줄 (`── ` 로 시작) */
const gap = Object.freeze({
  sourceChanged: (d, label, withMic) => `── ${timestamp(d)} 소리 출처 → ${label}${withMic ? ' + 마이크' : ''}`,
  languageChanged: (d, label) => `── ${timestamp(d)} 인식 언어 → ${label}`,
  resumed: (pausedClock, d) => `── ${pausedClock}–${timestamp(d)} 일시정지 후 이어서 녹음`,
  quietPaused: (quietClock, d) => `── ${quietClock}–${timestamp(d)} 말소리가 없어 자동 일시정지`,
  disconnected: (d, message) => `── ${timestamp(d)} 소리가 끊겼습니다 (${message})`,
  reconnected: (d) => `── ${timestamp(d)} 다시 연결됨`,
  recognitionFailed: (d, message) => `── ${timestamp(d)} 인식 실패: ${message}`,
});

/**
 * 이어 붙인 소리 안 발화 길이(초) durations 와 응답 구간 segs([{text, start, end, noSpeech}]) → 발화마다 붙일 글 조각 [[글…]…].
 * 지어낸 문장(말소리 없음 확률 0.6 이상·단골 문장)은 버린다. 이어 붙인 소리에서 발화 i 는 [앞 발화 길이 합, + 자기 길이].
 * 구간은 가운데 시각((start+end)/2)이 들어가는 발화에, 없으면 가장 가까운 발화에 붙인다 (맥 Transcriber.send)
 */
function assignSegments(durations, segs) {
  const spans = [];
  let at = 0;
  for (const d of durations) {
    spans.push([at, at + d]);
    at += d;
  }
  const parts = durations.map(() => []);
  if (!spans.length) return parts;
  for (const seg of segs ?? []) {
    const noSpeech = seg.noSpeech ?? seg.noSpeechProb ?? 0;
    if (!(noSpeech < Hallucination.NO_SPEECH_LIMIT) || Hallucination.isKnown(String(seg.text ?? ''))) continue;
    const text = trimWs(String(seg.text ?? ''));
    if (!text) continue;
    const mid = ((Number(seg.start) || 0) + (Number(seg.end) || 0)) / 2;
    let i = spans.findIndex(([a, b]) => mid >= a && mid < b);
    if (i < 0) {
      let best = Infinity;
      spans.forEach(([a, b], k) => {
        const d = mid < a ? a - mid : mid - b;
        if (d < best) {
          best = d;
          i = k;
        }
      });
    }
    parts[i].push(text);
  }
  return parts;
}

class Transcriber extends EventEmitter {
  /**
   * groq: segments(wav, {language, prompt, onFallback}) → [{text, start, end, noSpeech}] (없으면 transcribe → 글), translate(lines, context)
   * translate(lines, context): 다른 번역 서비스를 붙일 자리 (맥 Translation.run). 기본은 groq.translate
   * language(): 지금 인식 언어 코드 — 묶음 첫 발화를 넣는 순간 읽는다
   * autoTranslate(): 자동 번역 켬/끔
   * clock(): 끊김 줄 시각. setTimeout·clearTimeout: 묶음 60초 타이머 (시험은 손으로)
   */
  constructor({
    groq, translate, language = () => 'ko', autoTranslate = () => true, clock = () => new Date(),
    setTimeout: st = setTimeout, clearTimeout: ct = clearTimeout, batchSeconds = BATCH_SECONDS,
  } = {}) {
    super();
    if (!groq || (typeof groq.segments !== 'function' && typeof groq.transcribe !== 'function')) {
      throw new TypeError('Transcriber: groq 가 필요합니다');
    }
    this.groq = groq;
    this.translateFn = translate ?? ((lines, context) => groq.translate(lines, context));
    this.language = language;
    this.autoTranslate = autoTranslate;
    this.clock = clock;
    this.st = st;
    this.ct = ct;
    this.batchSeconds = batchSeconds;
    this.sendChain = Promise.resolve();
    this.batch = null; // 모으는 묶음 { items: [{samples, time}], language, s, timer }
    this.sending = 0; // 보내기 사슬에 걸린 묶음 수
    this.waiting = 0; // 보내기 사슬에 걸린 것 (묶음 + 그 뒤에 쓸 자리 줄). 0 이면 자리 줄을 바로 쓴다
    this.translating = null; // 진행 중인 번역 묶음 (Promise)
    this.untranslated = []; // [{ s, id }] — 세션이 바뀌어도 앞 세션 줄은 그 세션 기록으로 옮긴다
    this.sessions = new Map();
    this.sessionCount = 0;
    this._inflight = 0;
    this.startSession();
  }

  /** 새 받아쓰기를 시작할 때. 기록·문맥을 새로 (앞 세션에서 아직 오는 글·번역은 앞 세션으로 간다) */
  startSession() {
    this.flush(); // 모으던 묶음은 앞 세션 것
    this.sessionCount += 1;
    const s = { id: this.sessionCount, entries: [], lastText: '', times: [] };
    this.cur = s;
    this.sessions.set(s.id, s);
    for (const id of [...this.sessions.keys()]) if (id <= s.id - 5) this.sessions.delete(id);
  }

  get sessionId() {
    return this.cur.id;
  }

  /** 세션 상태 { id, entries, lastText, times } (최근 5개까지) */
  session(id) {
    return this.sessions.get(id) ?? null;
  }

  get entries() {
    return this.cur.entries;
  }

  get times() {
    return this.cur.times;
  }

  get inflight() {
    return this._inflight;
  }

  /** 모으는 묶음이나 보내기 사슬에 걸린 것이 있다 (종료·업데이트 설치 전에 기다린다) */
  get busy() {
    return Boolean(this.batch) || this.waiting > 0;
  }

  /**
   * 발화 하나를 묶음에 모은다. time: {start, end} — 녹음 파일 안 위치(초).
   * 묶음 첫 발화 시작 ~ 이 발화 끝이 60초를 넘으면 지금 묶음을 먼저 보내고 새 묶음을 시작한다.
   * 묶음에 첫 발화가 들어오고 60초가 지나면 보낸다 (말이 멈춰도 글이 갇히지 않게)
   */
  enqueue(samples, time) {
    if (this.batch && time.end - this.batch.items[0].time.start > this.batchSeconds) this.flush();
    if (!this.batch) {
      const b = { items: [], language: this.language(), s: this.cur, timer: null };
      b.timer = this.st(() => { if (this.batch === b) this.flush(); }, this.batchSeconds * 1000);
      b.timer?.unref?.();
      this.batch = b;
    }
    this.batch.items.push({ samples, time });
  }

  /** 모으던 묶음을 보내기 사슬에 건다 (일시정지·정지·출처 바꿈·자리 줄 앞). 그 묶음이 끝나면 풀리는 Promise */
  flush() {
    const b = this.batch;
    if (!b) return this.sendChain;
    this.batch = null;
    this.ct(b.timer);
    this.sending += 1;
    this.waiting += 1;
    const next = this.sendChain.then(() => this.send(b));
    this.sendChain = next;
    return next;
  }

  /** 모으던 묶음까지 보내고 그 글이 줄에 오를 때까지 ("저장됨" 띠는 그 뒤에) */
  async sent() {
    this.flush();
    for (;;) {
      const chain = this.sendChain;
      await chain;
      if (chain === this.sendChain && !this.batch) return;
    }
  }

  /** 모으던 묶음도 보내고, 보낸 묶음과 번역이 다 끝날 때까지 기다린다 */
  async idle() {
    this.flush();
    for (;;) {
      const chain = this.sendChain;
      await chain;
      if (this.translating) await this.translating;
      if (chain === this.sendChain && !this.translating && !this.batch) return;
    }
  }

  setInflight(n) {
    this._inflight = n;
    this.emit('inflight', n);
  }

  /** 받아쓰기 응답 구간. groq.segments 가 없으면(시연·옛 시험) transcribe 글을 첫 발화 한 구간으로 */
  async segmentsOf(wav, opts) {
    if (typeof this.groq.segments === 'function') return this.groq.segments(wav, opts);
    const r = await this.groq.transcribe(wav, opts);
    return typeof r === 'string' && r ? [{ text: r, start: 0, end: 0, noSpeech: 0 }] : [];
  }

  async send(b) {
    const s = b.s;
    const n = b.items.length;
    const total = b.items.reduce((a, it) => a + it.samples.length, 0);
    const audio = new Float32Array(total);
    let at = 0;
    for (const it of b.items) {
      audio.set(it.samples, at);
      at += it.samples.length;
    }
    const audioSecs = (total / SAMPLE_RATE).toFixed(1);
    const queued = this.sending - 1;
    this.setInflight(this._inflight + 1);
    // 앱 기록: 8초 넘게 걸린 것과 실패만 (매 묶음 남기지 않는다). 받아 적은 글은 남기지 않는다
    const t0 = Date.now();
    try {
      const segs = await this.segmentsOf(encodeWav(audio), {
        language: b.language,
        prompt: s.lastText,
        onFallback: (from, to) => {
          log.warn('받아쓰기', `모델 한도 초과로 바꿈 — ${from} → ${to}`);
          this.emit('notice', `${from} 한도 초과 → ${to}로 전환`);
        },
      });
      const took = Date.now() - t0;
      if (took > SLOW_MS) log.warn('받아쓰기', `느림 ${(took / 1000).toFixed(1)}초 (소리 ${audioSecs}초, 발화 ${n}개, 대기 ${queued}개)`);
      const parts = assignSegments(b.items.map((it) => it.samples.length / SAMPLE_RATE), segs);
      const added = [];
      parts.forEach((p, i) => {
        const text = sanitize(p.join(' '));
        if (!text || Hallucination.isRepeat(text, s.lastText)) return;
        if (!added.length) this.emit('failure', null);
        s.lastText = text;
        const { time } = b.items[i];
        const entry = { id: randomUUID(), kind: 'text', original: text, translation: null, time: [time.start, time.end] };
        s.entries.push(entry);
        s.times.push([time.start, time.end]);
        added.push(entry);
        this.emit('entry', entry, s);
      });
      if (!added.length) return;
      this.emit('times', s.times.slice(), s);
      // 한국어 강의는 옮기지 않는다
      if (this.autoTranslate() && b.language !== 'ko') {
        for (const e of added) this.untranslated.push({ s, id: e.id });
        this.pumpTranslation();
      }
    } catch (e) {
      // 이 묶음(최대 1분)은 잃었다. 어디부터 다시 들어야 하는지 알 수 있게 자리를 남긴다
      const message = e?.message ?? String(e);
      log.error('받아쓰기', `실패 ${((Date.now() - t0) / 1000).toFixed(1)}초 걸림 (소리 ${audioSecs}초, 발화 ${n}개): ${log.err(e)}`);
      this.emit('failure', message);
      this.writeGap(s, gap.recognitionFailed(this.clock(), message));
    } finally {
      this.sending -= 1;
      this.waiting -= 1;
      this.setInflight(this._inflight - 1);
    }
  }

  /** 밀린 줄을 묶어서 한 번에 옮긴다 (한 세션 줄끼리 10줄씩). 한 묶음이 끝나면 그동안 쌓인 줄로 다음 묶음을 보낸다 */
  pumpTranslation() {
    if (this.translating || this.untranslated.length === 0) return;
    const { s } = this.untranslated[0];
    let k = 0;
    while (k < this.untranslated.length && k < TRANSLATE_BATCH && this.untranslated[k].s === s) k++;
    const ids = this.untranslated.splice(0, k).map((u) => u.id);
    const byId = new Map(s.entries.map((e, i) => [e.id, i]));
    const lines = ids.map((id) => s.entries[byId.get(id)].original);
    // 첫 줄 바로 앞의 받아 적은 한 줄 (끊긴 문장 잇기용)
    const before = s.entries.slice(0, byId.get(ids[0]));
    const prev = before.filter((e) => e.kind === 'text').at(-1);
    const context = prev ? [prev.original] : [];

    this.translating = (async () => {
      let result = [];
      try {
        result = (await this.translateFn(lines, context)) ?? [];
      } catch (e) {
        log.error('번역', `${lines.length}줄 실패: ${log.err(e)}`);
        this.emit('notice', e?.message ?? String(e));
      }
      this.translating = null;
      ids.forEach((id, i) => {
        const t = result[i];
        const entry = s.entries[byId.get(id)];
        if (t != null && entry) {
          entry.translation = t;
          this.emit('translated', entry, s);
        }
      });
      this.pumpTranslation();
    })();
  }

  /** 시연 대본(EZRITE_DEMO_SCRIPT) 줄: Groq 없이 받아쓴 줄과 같은 모양으로 넣는다 */
  addScripted(text, time) {
    const s = this.cur;
    const entry = { id: randomUUID(), kind: 'text', original: text, translation: null, time: [time.start, time.end] };
    s.entries.push(entry);
    s.lastText = text;
    this.emit('entry', entry, s);
    s.times.push([time.start, time.end]);
    this.emit('times', s.times.slice(), s);
    return entry;
  }

  /** 시연 대본 번역. 다른 세션의 줄이면 버린다 */
  setTranslation(id, text) {
    const entry = this.cur.entries.find((e) => e.id === id);
    if (!entry) return;
    entry.translation = text;
    this.emit('translated', entry, this.cur);
  }

  writeGap(s, line) {
    const entry = { id: randomUUID(), kind: 'gap', original: line, translation: null, time: null };
    s.entries.push(entry);
    this.emit('gap', entry, s);
    return entry;
  }

  /**
   * 자리 표시 줄 (출처 바꿈·언어 바꿈·자동 쉼·이어서·끊김·다시 연결): 모으던 묶음을 먼저 보내고, 그 글이 줄에 오른 뒤에 쓴다.
   * 보낼 것도 기다리는 것도 없으면 바로 쓴다 (돌려줌: 쓴 줄, 나중에 쓰면 null). 안 그러면 1분치 글이 자리 줄 아래로 밀린다
   */
  addGap(line) {
    const s = this.cur;
    this.flush();
    if (!this.waiting) return this.writeGap(s, line);
    this.waiting += 1;
    this.sendChain = this.sendChain.then(() => {
      this.waiting -= 1;
      try {
        this.writeGap(s, line);
      } catch (e) {
        // 사슬이 끊기면 뒤 묶음을 영영 못 보낸다
        log.error('받아쓰기', `자리 줄 쓰기 실패: ${log.err(e)}`);
      }
    });
    return null;
  }

  /** 인식 언어를 바꾼 자리만 남긴다 */
  languageChanged(label) {
    return this.addGap(gap.languageChanged(this.clock(), label));
  }
}

/**
 * 소리 캡처가 끊겼을 때 다시 붙이기 (맥 Transcriber.reconnect 의 반복 규칙).
 * 횟수는 받아쓰기 시작·이어 하기 때 reset 한다.
 * run → true(다시 붙음) / false(횟수를 다 씀: MESSAGES.reconnectFailed 를 띄우고 멈출 것) / null(그 사이 멈춤)
 */
class CaptureRestarter {
  constructor({ maxRestarts = 5, waitMs = 2000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    this.maxRestarts = maxRestarts;
    this.waitMs = waitMs;
    this.sleep = sleep;
    this.restarts = 0;
  }

  reset() {
    this.restarts = 0;
  }

  /** onAttempt(n, 오류|null): 시도마다 (앱 기록, 1.3.2) */
  async run({ isActive, restart, onAttempt = () => {} }) {
    if (!isActive()) return null; // 일시정지로 멈춘 스트림은 다시 붙이지 않는다
    while (this.restarts < this.maxRestarts) {
      if (!isActive()) return null;
      this.restarts += 1;
      await this.sleep(this.waitMs);
      if (!isActive()) return null;
      try {
        await restart();
        onAttempt(this.restarts, null);
        return true;
      } catch (e) {
        onAttempt(this.restarts, e); // 다음 번에 다시
      }
    }
    return false;
  }
}
CaptureRestarter.MAX_RESTARTS = 5;
CaptureRestarter.WAIT_MS = 2000;

module.exports = {
  Transcriber, CaptureRestarter, encodeWav, sanitize, languageCode, LANGUAGES, TRANSLATE_BATCH, BATCH_SECONDS, MESSAGES, gap, timestamp, assignSegments,
};
