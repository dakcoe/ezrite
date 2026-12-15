'use strict';

// 맥 Transcriber.swift / Notes.sanitize / WAV.encode / AppState.languageCode 규칙 시험.
// 맥에는 이 부분 시험이 없어 모두 새로 쓴다. 네트워크는 가짜 groq 객체로 대신한다.
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('../lib/transcriber');

const { Transcriber, encodeWav, sanitize, languageCode, LANGUAGES, CaptureRestarter } = T;

// --- WAV ---

test('encodeWav: 16kHz mono 16-bit PCM 헤더 44바이트', () => {
  const w = encodeWav(new Float32Array([0, 0.5, -0.5, 2, -2]));
  assert.equal(w.length, 44 + 10);
  assert.equal(w.toString('ascii', 0, 4), 'RIFF');
  assert.equal(w.readUInt32LE(4), 36 + 10);
  assert.equal(w.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.equal(w.readUInt32LE(16), 16);
  assert.equal(w.readUInt16LE(20), 1); // PCM
  assert.equal(w.readUInt16LE(22), 1); // mono
  assert.equal(w.readUInt32LE(24), 16000);
  assert.equal(w.readUInt32LE(28), 32000);
  assert.equal(w.readUInt16LE(32), 2);
  assert.equal(w.readUInt16LE(34), 16);
  assert.equal(w.toString('ascii', 36, 40), 'data');
  assert.equal(w.readUInt32LE(40), 10);
  // ×32767 뒤 0 쪽으로 버림(Swift Int16(Float)), 범위 밖은 ±1 로 자른다
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => w.readInt16LE(44 + i * 2)), [0, 16383, -16383, 32767, -32767]);
});

test('encodeWav: 빈 소리도 헤더만 있는 올바른 파일, 일반 배열도 받는다', () => {
  const w = encodeWav([]);
  assert.equal(w.length, 44);
  assert.equal(w.readUInt32LE(40), 0);
  assert.equal(encodeWav([1]).readInt16LE(44), 32767);
});

test('encodeWav: NaN 은 0 으로', () => {
  assert.equal(encodeWav([NaN]).readInt16LE(44), 0);
});

// --- sanitize (Notes.sanitize: 같은 구절 반복 자르기) ---

test('sanitize: 같은 구절이 3번 이상 딱 맞게 반복되면 한 번만', () => {
  assert.equal(sanitize('감사 합니다 감사 합니다 감사 합니다'), '감사 합니다');
  assert.equal(sanitize('Go. go! GO go'), 'Go.');
});

test('sanitize: 끝 쉼표는 떼고, 2번 반복·딱 안 맞는 반복은 그대로', () => {
  assert.equal(sanitize('hello, hello, hello, hello,'), 'hello');
  assert.equal(sanitize('a b a b'), 'a b a b');
  assert.equal(sanitize('a b a b a b a'), 'a b a b a b a');
});

test('sanitize: 4단어 미만은 앞뒤 공백만 자른다, 연속 공백은 한 단어로 보지 않는다', () => {
  assert.equal(sanitize('  네 네 네 '), '네 네 네');
  assert.equal(sanitize('a  a   a    a'), 'a');
  assert.equal(sanitize(''), '');
});

// --- 언어 ---

test('언어 목록과 코드: 모르는 이름은 ko', () => {
  assert.deepEqual(LANGUAGES, [
    { label: '한국어', code: 'ko' }, { label: 'English', code: 'en' }, { label: '日本語', code: 'ja' },
  ]);
  assert.equal(languageCode('English'), 'en');
  assert.equal(languageCode('日本語'), 'ja');
  assert.equal(languageCode('한국어'), 'ko');
  assert.equal(languageCode('Deutsch'), 'ko');
});

// --- 끊김 표시 줄 ---

test('끊김 표시 줄 문구는 맥과 같다', () => {
  const d = new Date(2026, 9, 17, 9, 5, 7);
  assert.equal(T.timestamp(d), '09:05:07');
  assert.equal(T.gap.sourceChanged(d, 'Chrome', true), '── 09:05:07 소리 출처 → Chrome + 마이크');
  assert.equal(T.gap.sourceChanged(d, '마이크', false), '── 09:05:07 소리 출처 → 마이크');
  assert.equal(T.gap.languageChanged(d, 'English'), '── 09:05:07 인식 언어 → English');
  assert.equal(T.gap.resumed('09:00:00', d), '── 09:00:00–09:05:07 일시정지 후 이어서 녹음');
  assert.equal(T.gap.disconnected(d, '장치 없음'), '── 09:05:07 소리가 끊겼습니다 (장치 없음)');
  assert.equal(T.gap.reconnected(d), '── 09:05:07 다시 연결됨');
  assert.equal(T.gap.recognitionFailed(d, '오류'), '── 09:05:07 인식 실패: 오류');
  assert.equal(T.MESSAGES.noKey, 'Groq API 키가 없습니다. 설정에서 키를 입력하세요.');
  assert.equal(T.MESSAGES.reconnectFailed, '소리 캡처를 다시 붙이지 못했습니다. 받아쓰기를 다시 시작하세요.');
});

// --- Transcriber 흐름 ---

const CLOCK = new Date(2026, 9, 17, 10, 0, 0);

/**
 * 가짜 groq: 묶음마다 segments 결과를 차례로 돌려준다.
 * 값: 글(첫 발화 앞쪽 한 구간) / 구간 배열 [{text, start, end, noSpeech}] / Error / {text, delay, fallback}
 */
function fakeGroq(results, translations = []) {
  const calls = [];
  const tcalls = [];
  return {
    calls,
    tcalls,
    async segments(wav, opts) {
      calls.push({ wav, ...opts });
      const r = results.shift();
      if (r && r.delay) await new Promise((res) => setTimeout(res, r.delay));
      if (r instanceof Error) throw r;
      if (r && r.fallback) opts.onFallback?.('whisper-large-v3', 'whisper-large-v3-turbo');
      if (Array.isArray(r)) return r;
      const text = typeof r === 'string' ? r : r?.text ?? '';
      return [{ text, start: 0, end: 0.05, noSpeech: 0 }];
    },
    async translate(lines, context) {
      tcalls.push({ lines, context });
      const r = translations.shift();
      if (r instanceof Error) throw r;
      if (typeof r === 'function') return r(lines);
      return r ?? lines.map((l) => `[${l}]`);
    },
  };
}

function make(groq, opts = {}) {
  const t = new Transcriber({ groq, clock: () => CLOCK, language: () => opts.lang ?? 'ko', ...opts });
  const ev = { entry: [], translated: [], gap: [], failure: [], notice: [], inflight: [], times: [] };
  for (const k of Object.keys(ev)) t.on(k, (x) => ev[k].push(x));
  t.startSession();
  return { t, ev };
}

const samples = new Float32Array(1600);
/** 발화 하나씩 보내기 (예전 시험: 발화마다 한 번 보냄 → 넣고 바로 flush) */
const one = (t, time) => { t.enqueue(samples, time); t.flush(); };

test('Transcriber: 발화를 WAV 로 보내고, 직전 줄을 prompt 로 넘긴다', async () => {
  const g = fakeGroq(['첫 문장입니다', '둘째 문장입니다']);
  const { t, ev } = make(g);
  one(t, { start: 1, end: 2 });
  one(t, { start: 2, end: 3 });
  await t.idle();
  assert.deepEqual(t.entries.map((e) => e.original), ['첫 문장입니다', '둘째 문장입니다']);
  assert.equal(g.calls[0].prompt, '');
  assert.equal(g.calls[1].prompt, '첫 문장입니다');
  assert.equal(g.calls[0].language, 'ko');
  assert.equal(g.calls[0].wav.length, 44 + 3200);
  assert.deepEqual(t.entries[0].time, [1, 2]);
  assert.equal(t.entries[0].kind, 'text');
  assert.equal(ev.entry.length, 2);
  assert.deepEqual(ev.times.at(-1), [[1, 2], [2, 3]]);
});

test('Transcriber: 앞 발화가 늦게 끝나도 순서대로 보내고 순서대로 붙인다', async () => {
  const g = fakeGroq([{ text: '먼저', delay: 30 }, '나중']);
  const { t } = make(g);
  one(t, { start: 0, end: 1 });
  one(t, { start: 1, end: 2 });
  await t.idle();
  assert.deepEqual(t.entries.map((e) => e.original), ['먼저', '나중']);
  assert.equal(g.calls[1].prompt, '먼저');
});

test('Transcriber: 언어는 발화를 넣는 순간의 값을 쓴다', async () => {
  let lang = 'en';
  const g = fakeGroq(['a', 'b']);
  const { t } = make(g, { language: () => lang, autoTranslate: () => false });
  one(t, { start: 0, end: 1 });
  lang = 'ja';
  one(t, { start: 1, end: 2 });
  await t.idle();
  assert.deepEqual(g.calls.map((c) => c.language), ['en', 'ja']);
});

test('Transcriber: 빈 결과와 바로 앞 줄 반복은 버리고, 반복 반복 구절은 잘라 붙인다', async () => {
  const g = fakeGroq(['', '이 그래프를 보면 올라가요', '이 그래프를 보면 올라가요.', '네 네 네 네', '네 네 네 네']);
  const { t } = make(g);
  for (let i = 0; i < 5; i++) one(t, { start: i, end: i + 1 });
  await t.idle();
  // "네 네 네 네" → sanitize → "네" (짧은 대답은 반복이어도 남긴다)
  assert.deepEqual(t.entries.map((e) => e.original), ['이 그래프를 보면 올라가요', '네', '네']);
  assert.equal(g.calls[2].prompt, '이 그래프를 보면 올라가요');
});

test('Transcriber: 인식 실패는 오류를 알리고 끊김 줄을 남긴 뒤 다음 발화는 계속', async () => {
  const g = fakeGroq([new Error('Groq 서버 일시 장애 (502) — 3번 다시 보냈지만 실패'), '다음']);
  const { t, ev } = make(g);
  one(t, { start: 0, end: 1 });
  one(t, { start: 1, end: 2 });
  await t.idle();
  assert.deepEqual(ev.failure, ['Groq 서버 일시 장애 (502) — 3번 다시 보냈지만 실패', null]);
  assert.deepEqual(t.entries.map((e) => [e.kind, e.original]), [
    ['gap', '── 10:00:00 인식 실패: Groq 서버 일시 장애 (502) — 3번 다시 보냈지만 실패'],
    ['text', '다음'],
  ]);
  assert.equal(ev.gap.length, 1);
  assert.equal(g.calls[1].prompt, ''); // 실패한 구간은 문맥이 되지 않는다
});

test('Transcriber: 모델 전환을 알린다', async () => {
  const g = fakeGroq([{ text: '됨', fallback: true }]);
  const { t, ev } = make(g);
  one(t, { start: 0, end: 1 });
  await t.idle();
  assert.deepEqual(ev.notice, ['whisper-large-v3 한도 초과 → whisper-large-v3-turbo로 전환']);
});

test('Transcriber: 보내 놓고 기다리는 수(inflight)를 알린다', async () => {
  const g = fakeGroq(['a', 'b']);
  const { t, ev } = make(g);
  one(t, { start: 0, end: 1 });
  one(t, { start: 1, end: 2 });
  assert.equal(t.inflight, 0); // 아직 시작 전
  await t.idle();
  assert.deepEqual(ev.inflight, [1, 0, 1, 0]);
  assert.equal(t.inflight, 0);
});

test('Transcriber: 한국어는 옮기지 않는다', async () => {
  const g = fakeGroq(['한국어 강의']);
  const { t } = make(g, { lang: 'ko' });
  one(t, { start: 0, end: 1 });
  await t.idle();
  assert.equal(g.tcalls.length, 0);
  assert.equal(t.entries[0].translation, null);
});

test('Transcriber: 자동 번역을 끄면 옮기지 않는다', async () => {
  const g = fakeGroq(['hello']);
  const { t } = make(g, { lang: 'en', autoTranslate: () => false });
  one(t, { start: 0, end: 1 });
  await t.idle();
  assert.equal(g.tcalls.length, 0);
});

test('Transcriber: 영어는 옮기고, 옮긴 줄을 알린다', async () => {
  const g = fakeGroq(['hello there']);
  const { t, ev } = make(g, { lang: 'en' });
  one(t, { start: 0, end: 1 });
  await t.idle();
  assert.deepEqual(g.tcalls, [{ lines: ['hello there'], context: [] }]);
  assert.equal(t.entries[0].translation, '[hello there]');
  assert.equal(ev.translated.length, 1);
  assert.equal(ev.translated[0].id, t.entries[0].id);
});

test('Transcriber: 번역은 한 번에 하나씩, 밀린 줄은 10줄씩 묶고 앞 받아 적은 줄을 문맥으로 준다', async () => {
  const lines = Array.from({ length: 13 }, (_, i) => `line number ${i}`);
  let release;
  const gate = new Promise((r) => { release = r; });
  const g = fakeGroq([...lines], [
    async (ls) => { await gate; return ls.map((l) => `t:${l}`); },
  ]);
  const { t } = make(g, { lang: 'en' });
  for (let i = 0; i < 13; i++) one(t, { start: i, end: i + 1 });
  // 첫 줄 번역이 붙잡혀 있는 동안 나머지 12줄이 쌓인다
  await new Promise((r) => setTimeout(r, 20));
  release();
  await t.idle();
  assert.deepEqual(g.tcalls.map((c) => c.lines.length), [1, 10, 2]);
  assert.deepEqual(g.tcalls[0].context, []);
  assert.deepEqual(g.tcalls[1].context, ['line number 0']);
  assert.deepEqual(g.tcalls[2].context, ['line number 10']);
  assert.ok(t.entries.every((e) => e.translation && e.translation.startsWith('t:') || e.translation === `[${e.original}]`));
});

test('Transcriber: 문맥은 끊김 줄을 건너뛴 바로 앞 받아 적은 줄', async () => {
  const g = fakeGroq(['before line', new Error('x'), 'after line'], [['B'], ['A']]);
  const { t } = make(g, { lang: 'en' });
  one(t, { start: 0, end: 1 });
  await t.idle();
  one(t, { start: 1, end: 2 });
  one(t, { start: 2, end: 3 });
  await t.idle();
  assert.deepEqual(g.tcalls[1], { lines: ['after line'], context: ['before line'] });
});

test('Transcriber: 번역 응답에서 못 찾은 줄(null)은 비워 두고, 실패는 알림만', async () => {
  const g = fakeGroq(['one', 'two'], [[null], new Error('번역 한도 초과')]);
  const { t, ev } = make(g, { lang: 'en' });
  one(t, { start: 0, end: 1 });
  await t.idle();
  one(t, { start: 1, end: 2 });
  await t.idle();
  assert.deepEqual(t.entries.map((e) => e.translation), [null, null]);
  assert.deepEqual(ev.notice, ['번역 한도 초과']);
  assert.equal(ev.translated.length, 0);
});

test('Transcriber: 번역 도중 새 세션이 시작되면 옛 번역은 옛 세션 줄에만 붙는다 (지금 줄은 그대로)', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const g = fakeGroq(['old', 'new'], [async (ls) => { await gate; return ['OLD']; }, ['NEW']]);
  const { t, ev } = make(g, { lang: 'en' });
  one(t, { start: 0, end: 1 });
  await new Promise((r) => setTimeout(r, 10));
  t.startSession();
  one(t, { start: 0, end: 1 });
  await new Promise((r) => setTimeout(r, 10));
  release();
  await t.idle();
  assert.deepEqual(t.entries.map((e) => [e.original, e.translation]), [['new', 'NEW']]);
  assert.deepEqual(ev.translated.map((e) => [e.original, e.translation]), [['old', 'OLD'], ['new', 'NEW']]);
});

test('Transcriber: 새 세션은 기록·문맥을 비운다', async () => {
  const g = fakeGroq(['a b c d e f', 'a b c d e f']);
  const { t } = make(g);
  one(t, { start: 0, end: 1 });
  await t.idle();
  t.startSession();
  one(t, { start: 0, end: 1 });
  await t.idle();
  assert.equal(g.calls[1].prompt, '');
  assert.equal(t.entries.length, 1); // 앞 세션과 같아도 반복으로 보지 않는다
});

test('Transcriber: languageChanged 는 바꾼 자리만 남긴다', () => {
  const { t, ev } = make(fakeGroq([]));
  t.languageChanged('English');
  assert.deepEqual(t.entries.map((e) => e.original), ['── 10:00:00 인식 언어 → English']);
  assert.equal(ev.gap.length, 1);
});

test('Transcriber: 맞춤 번역 함수를 주면 그것을 쓴다 (다른 서비스 붙일 자리)', async () => {
  const seen = [];
  const g = fakeGroq(['hi']);
  const { t } = make(g, { lang: 'en', translate: async (lines, ctx) => { seen.push([lines, ctx]); return ['안녕']; } });
  one(t, { start: 0, end: 1 });
  await t.idle();
  assert.deepEqual(seen, [[['hi'], []]]);
  assert.equal(g.tcalls.length, 0);
  assert.equal(t.entries[0].translation, '안녕');
});

test('Transcriber: groq 가 없으면 TypeError', () => {
  assert.throws(() => new Transcriber({}), TypeError);
});

test('Transcriber: 기본 시계·언어로도 동작한다', async () => {
  const t = new Transcriber({ groq: fakeGroq(['x']) });
  t.startSession();
  one(t, { start: 0, end: 1 });
  await t.idle();
  assert.equal(t.entries[0].original, 'x');
});

// --- 1.4.0 발화 1분 묶음 (맥 Transcriber enqueue·flushBatch·chain·note·send) ---

const secs = (n) => new Float32Array(Math.round(n * 16000));

/** 손으로 돌리는 타이머 */
function fakeTimers() {
  const list = [];
  return {
    list,
    setTimeout: (fn, ms) => { const h = { fn, ms, done: false }; list.push(h); return h; },
    clearTimeout: (h) => { if (h) h.done = true; },
    fire: () => { for (const h of list.filter((x) => !x.done)) { h.done = true; h.fn(); } },
  };
}

test('묶음 (맥 시험): 발화 3개(8·5·10초)를 이어 붙여 한 번에, 구간 가운데 시각으로 발화에 붙여 줄 2개, 시각은 원래 위치', async () => {
  const g = fakeGroq([[{ text: ' First.', start: 0, end: 7.5, noSpeech: 0.01 }, { text: ' Third.', start: 13.5, end: 22, noSpeech: 0.02 }]]);
  const { t, ev } = make(g, { autoTranslate: () => false });
  t.enqueue(secs(8), { start: 100, end: 108 });
  t.enqueue(secs(5), { start: 120, end: 125 });
  t.enqueue(secs(10), { start: 140, end: 150 });
  assert.equal(g.calls.length, 0, '모으는 동안은 보내지 않는다');
  await t.idle();
  assert.equal(g.calls.length, 1);
  assert.equal(g.calls[0].wav.length, 44 + 23 * 16000 * 2, '소리만 빈틈없이 이어 붙인 WAV 한 개');
  assert.deepEqual(t.entries.map((e) => [e.original, e.time]), [['First.', [100, 108]], ['Third.', [140, 150]]]);
  assert.deepEqual(ev.times.at(-1), [[100, 108], [140, 150]]);
});

test('묶음 나누기: 묶음 첫 발화 시작 ~ 새 발화 끝이 60초를 넘으면 먼저 보내고 새 묶음, 다음 prompt 는 앞 묶음 마지막 줄', async () => {
  const g = fakeGroq(['앞 묶음 글입니다', '뒤 묶음 글입니다']);
  const { t } = make(g);
  t.enqueue(secs(10), { start: 0, end: 10 });
  t.enqueue(secs(10), { start: 40, end: 50 });
  t.enqueue(secs(10), { start: 52, end: 62 }); // 0 ~ 62 > 60 → 앞 둘을 먼저
  await new Promise((r) => setImmediate(r));
  assert.equal(g.calls.length, 1);
  assert.equal(g.calls[0].wav.length, 44 + 20 * 16000 * 2);
  await t.idle();
  assert.equal(g.calls.length, 2);
  assert.equal(g.calls[1].prompt, '앞 묶음 글입니다');
  assert.deepEqual(t.entries.map((e) => e.time), [[0, 10], [52, 62]]);
});

test('묶음 타이머: 첫 발화가 들어오고 60초 지나면 말이 멈춰도 보낸다. 언어는 묶음 첫 발화 때의 것', async () => {
  const timers = fakeTimers();
  let lang = 'en';
  const g = fakeGroq(['hello there']);
  const { t } = make(g, { language: () => lang, autoTranslate: () => false, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout });
  t.enqueue(secs(6), { start: 0, end: 6 });
  lang = 'ja';
  t.enqueue(secs(6), { start: 8, end: 14 });
  assert.equal(timers.list.length, 1);
  assert.equal(timers.list[0].ms, 60_000);
  assert.equal(g.calls.length, 0);
  timers.fire();
  await new Promise((r) => setImmediate(r));
  assert.equal(g.calls.length, 1);
  assert.equal(g.calls[0].language, 'en');
  await t.idle();
});

test('구간 거르기·붙이기: 말소리 없음 확률 0.6 이상·단골 문장은 버리고, 어느 발화에도 안 드는 가운데 시각은 가장 가까운 발화로, 한 발화의 여러 구간은 빈칸으로', async () => {
  const g = fakeGroq([[
    { text: ' Alpha', start: 0, end: 2, noSpeech: 0.1 },
    { text: ' beta.', start: 2, end: 4, noSpeech: 0.1 },
    { text: ' noise', start: 5, end: 6, noSpeech: 0.9 },
    { text: ' Thank you.', start: 6, end: 7, noSpeech: 0.1 },
    { text: ' Gamma.', start: 9.5, end: 11, noSpeech: 0.1 }, // 가운데 10.25 > 끝(10) → 마지막 발화
  ]]);
  const { t } = make(g, { autoTranslate: () => false });
  t.enqueue(secs(5), { start: 0, end: 5 });
  t.enqueue(secs(5), { start: 7, end: 12 });
  await t.idle();
  assert.deepEqual(t.entries.map((e) => [e.original, e.time]), [['Alpha beta.', [0, 5]], ['Gamma.', [7, 12]]]);
  assert.deepEqual(T.assignSegments([5, 5], [{ text: 'x', start: 4, end: 7, noSpeech: 0 }]), [[], ['x']], '가운데 5.5 는 둘째 발화');
});

test('묶음 실패: 그 묶음 전체를 잃고 "인식 실패" 자리 한 줄, 다음 묶음은 계속', async () => {
  const g = fakeGroq([new Error('Groq 서버 일시 장애 (502)'), '다음 묶음']);
  const { t } = make(g);
  t.enqueue(secs(5), { start: 0, end: 5 });
  t.enqueue(secs(5), { start: 6, end: 11 });
  t.flush();
  one(t, { start: 12, end: 13 });
  await t.idle();
  assert.deepEqual(t.entries.map((e) => [e.kind, e.original]), [['gap', '── 10:00:00 인식 실패: Groq 서버 일시 장애 (502)'], ['text', '다음 묶음']]);
});

test('자리 줄: 모으던 묶음을 먼저 보내고 그 글이 줄에 오른 뒤에 쓴다. 보낼 것도 기다리는 것도 없으면 바로', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const g = fakeGroq([{ text: '앞 글', delay: 0 }]);
  const orig = g.segments.bind(g);
  g.segments = async (...a) => { await gate; return orig(...a); };
  const { t } = make(g);
  t.enqueue(secs(5), { start: 0, end: 5 });
  t.addGap('── 자리');
  assert.equal(g.calls.length, 0, '보내기는 다음 차례에 시작');
  assert.deepEqual(t.entries, [], '글보다 먼저 쓰지 않는다');
  release();
  await t.idle();
  assert.deepEqual(t.entries.map((e) => e.original), ['앞 글', '── 자리']);
  t.addGap('── 바로');
  assert.equal(t.entries.at(-1).original, '── 바로');
});

test('정지 뒤 늦게 온 마지막 묶음 글·번역은 새 녹음이 아니라 그 녹음(세션)으로 간다', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const g = fakeGroq(['last words of old']);
  const orig = g.segments.bind(g);
  g.segments = async (...a) => { await gate; return orig(...a); };
  const { t } = make(g, { lang: 'en' });
  const seen = [];
  t.on('entry', (e, s) => seen.push([e.original, s.id]));
  const oldId = t.sessionId;
  t.enqueue(secs(5), { start: 0, end: 5 });
  const done = t.flush();
  t.startSession();
  release();
  await done;
  await t.idle();
  assert.deepEqual(seen, [['last words of old', oldId]]);
  assert.deepEqual(t.entries, [], '새 세션 줄에는 섞이지 않는다');
  assert.deepEqual(t.session(oldId).entries.map((e) => [e.original, e.translation]), [['last words of old', '[last words of old]']]);
});

test('sent(): 모으던 묶음까지 보내고 줄에 오를 때까지 기다린다 ("저장됨" 띠는 그 뒤)', async () => {
  const g = fakeGroq(['짧은 녹음']);
  const { t } = make(g);
  t.enqueue(secs(3), { start: 0, end: 3 });
  await t.sent();
  assert.deepEqual(t.entries.map((e) => e.original), ['짧은 녹음']);
});

// --- 다시 붙이기 ---

test('CaptureRestarter: 2초 쉬고 다시 붙이기를 5번까지, 성공하면 true', async () => {
  const sleeps = [];
  const r = new CaptureRestarter({ sleep: async (ms) => sleeps.push(ms) });
  assert.equal(CaptureRestarter.MAX_RESTARTS, 5);
  assert.equal(CaptureRestarter.WAIT_MS, 2000);
  let tries = 0;
  const ok = await r.run({ isActive: () => true, restart: async () => { tries++; if (tries < 3) throw new Error('x'); } });
  assert.equal(ok, true);
  assert.equal(tries, 3);
  assert.deepEqual(sleeps, [2000, 2000, 2000]);
});

test('CaptureRestarter: 횟수는 세션 안에서 이어지고 다 쓰면 false, reset 으로 되돌린다', async () => {
  const r = new CaptureRestarter({ sleep: async () => {} });
  let tries = 0;
  const fail = async () => { tries++; throw new Error('x'); };
  assert.equal(await r.run({ isActive: () => true, restart: async () => { tries++; } }), true);
  assert.equal(await r.run({ isActive: () => true, restart: fail }), false);
  assert.equal(tries, 5);
  assert.equal(await r.run({ isActive: () => true, restart: fail }), false);
  assert.equal(tries, 5); // 남은 횟수 없음
  r.reset();
  assert.equal(await r.run({ isActive: () => true, restart: async () => {} }), true);
});

test('CaptureRestarter: 기다리는 사이 멈추면(정지·일시정지) 붙이지 않고 null', async () => {
  let active = true;
  const r = new CaptureRestarter({ sleep: async () => { active = false; } });
  let tries = 0;
  assert.equal(await r.run({ isActive: () => active, restart: async () => { tries++; } }), null);
  assert.equal(tries, 0);
  assert.equal(await new CaptureRestarter().run({ isActive: () => false, restart: async () => {} }), null);
});

test('개발용 EZRITE_BATCH_SECONDS(0 넘고 60 까지)·EZRITE_FAKE_GROQ_MS(0~5000), 그 밖은 기본', () => {
  const { parseDevEnv } = require('../lib/ui');
  assert.equal(parseDevEnv({}).batchSeconds, null);
  assert.equal(parseDevEnv({ EZRITE_BATCH_SECONDS: '1' }).batchSeconds, 1);
  assert.equal(parseDevEnv({ EZRITE_BATCH_SECONDS: '0' }).batchSeconds, null);
  assert.equal(parseDevEnv({ EZRITE_BATCH_SECONDS: '600' }).batchSeconds, null);
  assert.equal(parseDevEnv({ EZRITE_BATCH_SECONDS: '0.2' }).batchSeconds, 0.2);
  assert.equal(parseDevEnv({}).fakeGroqMs, null);
  assert.equal(parseDevEnv({ EZRITE_FAKE_GROQ_MS: '0' }).fakeGroqMs, 0);
  assert.equal(parseDevEnv({ EZRITE_FAKE_GROQ_MS: '9999' }).fakeGroqMs, null);
  assert.equal(T.BATCH_SECONDS, 60);
});

test('개발용 가짜 Groq: 묶음 WAV 길이를 읽어 5초마다 한 구간 (줄이 여러 개 생기게)', async () => {
  const { fakeFetch, wavSeconds } = require('../lib/fakegroq');
  const { GroqClient } = require('../lib/groq');
  const wav = encodeWav(new Float32Array(12 * 16000));
  const body = Buffer.concat([Buffer.from('--b\r\n\r\n'), wav, Buffer.from('\r\n--b--')]);
  assert.equal(wavSeconds(body), 12);
  assert.equal(wavSeconds(Buffer.from('nothing')), 0);
  const res = await fakeFetch({ delayMs: 0 })(GroqClient.TRANSCRIBE_URL, { body });
  const obj = await res.json();
  assert.deepEqual(obj.segments.map((s) => [s.start, s.end]), [[0, 4.5], [5, 9.5], [10, 12]]);
});
