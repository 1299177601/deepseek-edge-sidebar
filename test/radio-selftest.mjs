// Node 自测（不依赖浏览器）：纯函数、VAD 切片、WebM 打包、后台控制队列、DOM id 对齐
// 运行：node test/radio-selftest.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('PASS', name);
  } catch (e) {
    console.error('FAIL', name, '-', e.message);
    process.exitCode = 1;
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('PASS', name);
  } catch (e) {
    console.error('FAIL', name, '-', e.message);
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------------------
// 1) offscreen.js：在 vm 中用 stub chrome 加载，测纯函数 / VAD / 打包
// ---------------------------------------------------------------------------
const perf = { now: () => 0 };
const messages = [];
const offMessageListeners = [];
const offCtx = {
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  Blob,
  AbortController,
  FormData,
  URL,
  performance: perf,
  navigator: {},
  fetch: undefined,
  chrome: {
    runtime: {
      onMessage: {
        addListener: (fn) => {
          offMessageListeners.push(fn);
        }
      },
      sendMessage: (msg, cb) => {
        messages.push(msg);
        if (typeof cb === 'function') cb();
      }
    },
    storage: {
      onChanged: { addListener: () => {} },
      local: { get: async (defaults) => (defaults && typeof defaults === 'object' ? { ...defaults } : {}) },
      session: { get: async () => ({}), set: async () => {} }
    }
  }
};
vm.createContext(offCtx);
vm.runInContext(read('radio-terms.js'), offCtx, { filename: 'terms.js' });
vm.runInContext(read('radio-sessions.js'), offCtx, { filename: 'radio-sessions.js' });
vm.runInContext(read('radio-offscreen.js'), offCtx, { filename: 'offscreen.js' });
// 前面的用例会 stub 掉 translateText，这里保留一份真实的引用给后面走完整翻译链路的用例。
vm.runInContext('globalThis.__origTranslateText = translateText;', offCtx);
vm.runInContext('globalThis.__origRunQueue = runQueue;', offCtx);
vm.runInContext('globalThis.__origTranscribe = transcribe;', offCtx);
await sleep(30);

const runInOff = (code) => vm.runInContext(code, offCtx);

check('parseTranslation: ```json fence', () => {
  const out = JSON.parse(runInOff('JSON.stringify(parseTranslation("```json\\n{\\"translation\\":\\"收到\\",\\"notes\\":\\"10-4 = 收到\\"}\\n```"))'));
  assert.deepEqual(out, { translation: '收到', notes: '10-4 = 收到' });
});
check('parseTranslation: plain text fallback', () => {
  const out = JSON.parse(runInOff('JSON.stringify(parseTranslation("好的，我明白了。"))'));
  assert.deepEqual(out, { translation: '好的，我明白了。', notes: '' });
});
check('parseTranslation: prose around JSON', () => {
  const out = JSON.parse(runInOff('JSON.stringify(parseTranslation("结果如下：{\\"translation\\":\\"前方路口\\",\\"notes\\":\\"10-20 位置\\"} 完毕"))'));
  assert.equal(out.translation, '前方路口');
  assert.equal(out.notes, '10-20 位置');
});
check('parseTranslation: empty stays empty', () => {
  const out = JSON.parse(runInOff('JSON.stringify(parseTranslation(""))'));
  assert.equal(out.translation, '');
});

const ign = (s) => runInOff(`shouldIgnoreTranscript(${JSON.stringify(s)})`);
check('filter: "Thank you." is ignored', () => assert.equal(ign('Thank you.'), true));
check('filter: "(shots fired)" is kept', () => assert.equal(ign('(shots fired)'), false));
check('filter: "[MUSIC]" is ignored', () => assert.equal(ign('[MUSIC]'), true));
check('filter: dispatch text is kept', () => assert.equal(ign('Unit 7, shots fired at 5th and Main.'), false));
check('filter: non-latin text is kept (multi-language)', () => assert.equal(ign('啊啊啊'), false));

const prompt = runInOff('buildSystemPrompt()');
check('system prompt contains terms and JSON instruction', () => {
  assert.match(prompt, /BOLO/);
  assert.match(prompt, /10-4/);
  assert.match(prompt, /Code 3/);
  assert.match(prompt, /JSON/);
});
const userMsg = runInOff("buildUserMessage('Code 3 requested', [{ raw: 'Engine 5 responding', translation: '5号车前往' }])");
check('user message carries EN+ZH history', () => {
  assert.match(userMsg, /EN: Engine 5 responding/);
  assert.match(userMsg, /ZH: 5号车前往/);
  assert.match(userMsg, /Code 3 requested/);
});
check('user message without history has no context header', () => {
  const m = runInOff("buildUserMessage('Test', [])");
  assert.doesNotMatch(m, /EN:/);
});
check('terms data shape', () => {
  const t = JSON.parse(
    runInOff(
      'JSON.stringify({ tc: RADIO_TERMS.tenCodes.length, rc: RADIO_TERMS.responseCodes.length, tm: RADIO_TERMS.terms.length, bad: [...RADIO_TERMS.tenCodes, ...RADIO_TERMS.responseCodes, ...RADIO_TERMS.terms].filter(r => !Array.isArray(r) || r.length !== 2 || typeof r[0] !== "string" || typeof r[1] !== "string").length })'
    )
  );
  assert.equal(t.bad, 0);
  assert.ok(t.tc >= 20 && t.rc >= 3 && t.tm >= 15);
});
check('source language: non-English prompts are generic, without the US police term table', () => {
  const ja = runInOff("buildSystemPrompt('', 'ja')");
  assert.match(ja, /日语/);
  assert.doesNotMatch(ja, /BOLO/);
  const auto = runInOff("buildSystemPrompt('', 'auto')");
  assert.match(auto, /自动检测/);
  assert.doesNotMatch(auto, /常见 10-codes：/);
  const u = runInOff("buildUserMessage('こんにちは', { pairs: [{ rawEn: '前の文', zh: '前一句' }] }, 'ja')");
  assert.match(u, /日语/);
  assert.match(u, /原文: 前の文/);
  assert.match(u, /译文: 前一句/);
  assert.doesNotMatch(u, /英文转写/);
  const en = runInOff("buildSystemPrompt('', 'en')");
  assert.match(en, /BOLO/);
  assert.match(en, /10-4/);
  const ask = JSON.parse(runInOff("JSON.stringify(buildInterjectionMessages('这是什么意思？', {}, '', 'ja'))"));
  assert.match(ask[0].content, /日语/);
  assert.equal(runInOff("normalizeSourceLang('xx')"), 'en');
  assert.equal(runInOff("normalizeSourceLang('ja')"), 'ja');
});

await checkAsync('VAD: needs ~200ms above threshold, slices after 1.2s silence', async () => {
  runInOff(`
    performance.now = () => __t;
    runQueue = async () => {};
    activeSession = 42;
    thresholdDb = -40;
    silenceMs = 1200;
    resetVadState();
    __v = 0.1;
    analyserRef = { fftSize: 4, getFloatTimeDomainData: (buf) => { for (let i = 0; i < buf.length; i++) buf[i] = __v; } };
    __t = 0; vadTick(42);
    __speakAfter1 = speaking;
    __t = 100; vadTick(42);
    __speakAfter2 = speaking;
    __v = 0;
    __t = 200; vadTick(42);
    __t = 1300; vadTick(42);
    __speakBeforeTimeout = speaking;
    __t = 1401; vadTick(42);
    __speakAfterTimeout = speaking;
  `);
  const o = JSON.parse(runInOff('JSON.stringify({ a: __speakAfter1, b: __speakAfter2, c: __speakBeforeTimeout, d: __speakAfterTimeout })'));
  assert.equal(o.a, false, '1st tick should not trigger');
  assert.equal(o.b, true, '2nd tick should enter speaking');
  assert.equal(o.c, true, 'still speaking before 1200ms silence');
  assert.equal(o.d, false, 'segment finished after 1200ms silence');
});

await checkAsync('fixed mode: slices on fixed window and skips silent windows', async () => {
  const out = JSON.parse(
    runInOff(`(() => {
      performance.now = () => __t;
      runQueue = async () => {};
      activeSession = 42;
      thresholdDb = -40;
      silenceMs = 1200;
      segmentMode = 'fixed';
      fixedSegmentMs = 10000;
      resetVadState();
      headerChunk = new Blob(['H'.repeat(1200)]);
      __v = 0.1;
      analyserRef = { fftSize: 4, getFloatTimeDomainData: (buf) => { for (let i = 0; i < buf.length; i++) buf[i] = __v; } };
      function __tick(t) { __t = t; currentChunks.push(new Blob(['x'.repeat(1200)])); vadTick(42); }
      __tick(1000);
      __tick(1100);
      __tick(11100);
      const seg1 = queue.length;
      __v = 0;
      __tick(11200);
      __tick(11300);
      __tick(21200);
      const seg2 = queue.length;
      __v = 0.1;
      __tick(21300);
      __tick(21400);
      __tick(21500);
      __tick(21600);
      __tick(31500);
      const seg3 = queue.length;
      const mode = segmentMode;
      segmentMode = 'vad';
      resetVadState();
      return JSON.stringify({ seg1, seg2, seg3, mode });
    })()`)
  );
  assert.equal(out.mode, 'fixed', 'mode stays fixed during test');
  assert.equal(out.seg1, 1, 'first voiced window should be sliced');
  assert.equal(out.seg2, 1, 'silent window should be skipped');
  assert.equal(out.seg3, 2, 'second voiced window should be sliced');
});

await checkAsync('packaging: header + prebuffer + live chunk, header appears once', async () => {
  const res = await runInOff(`(async () => {
    runQueue = async () => {};
    headerChunk = new Blob(['H'.repeat(1200)]);
    speaking = true;
    preBuffer = [headerChunk, new Blob(['P'.repeat(600)])];
    currentChunks = preBuffer.slice();
    onRecorderData({ data: new Blob(['A'.repeat(700)]) });
    finishSegment();
    const job = queue[queue.length - 1];
    return job ? await job.blob.text() : '';
  })()`);
  assert.equal(res.length, 1200 + 600 + 700);
  assert.equal(res.slice(0, 1200), 'H'.repeat(1200));
  assert.equal(res.slice(1200, 1800), 'P'.repeat(600));
  assert.equal(res.slice(1800), 'A'.repeat(700));
});

check('stripOverlap: removes duplicated head words (case/punctuation-insensitive)', () => {
  const r = runInOff(`stripOverlap('Unit 12 respond to a report of a suspicious vehicle at Fifth and Main.', 'suspicious vehicle at Fifth and Main and it is blocking the road')`);
  assert.equal(r, 'and it is blocking the road');
});
check('stripOverlap: keeps text when no overlap', () => {
  const r = runInOff(`stripOverlap('Unit 12 respond.', 'Code 2, lights and siren')`);
  assert.equal(r, 'Code 2, lights and siren');
});
check('stripOverlap: single shared word is not removed', () => {
  const r = runInOff(`stripOverlap('Copy that.', 'Copy the plate please')`);
  assert.equal(r, 'Copy the plate please');
});
check('stripOverlap: fully duplicated segment becomes empty', () => {
  const r = runInOff(`stripOverlap('unit seven respond to a suspicious vehicle', 'a suspicious vehicle')`);
  assert.equal(r, '');
});
check('stripOverlap: misaligned overlap with a cut word (detectives and li- / detectives and London)', () => {
  const r = runInOff(`stripOverlap("It's the golden age of detectives, and li-", 'detectives and London is crawling with competitors.')`);
  assert.equal(r, 'London is crawling with competitors.');
});
check('stripOverlap: misaligned overlap with a rewritten head (my assistant / She)', () => {
  const r = runInOff(`stripOverlap('So my assistant slapped on a pair of bunny ears.', 'She slapped on a pair of bunny ears to hand out flyers, picked a few fights.')`);
  assert.equal(r, 'to hand out flyers, picked a few fights.');
});
check('stripOverlap: shared two-word phrase in the middle is kept', () => {
  const r = runInOff(`stripOverlap('Ladies and gentlemen, thank you for watching this long broadcast.', 'Next up, thank you for your patience.')`);
  assert.equal(r, 'Next up, thank you for your patience.');
});
check('stripOverlap: CJK (no spaces) strips duplicated suffix/prefix by characters', () => {
  assert.equal(
    runInOff(`stripOverlap('这是第一句中文测试内容', '测试内容，这是第二句')`),
    '这是第二句'
  );
  // 两个字的常见词重合不算重复，保留原文
  assert.equal(runInOff(`stripOverlap('今天天气不错我们', '我们出发吧')`), '我们出发吧');
});
check('trimDanglingTail: drops a half-word cut at the window edge', () => {
  const r = runInOff(`trimDanglingTail("It's the golden age of detectives and li-")`);
  assert.equal(r, "It's the golden age of detectives and");
});
check('trimDanglingTail: keeps real hyphenated words and radio codes', () => {
  assert.equal(runInOff(`trimDanglingTail('Respond code 10-4, it is well-known')`), 'Respond code 10-4, it is well-known');
  assert.equal(runInOff(`trimDanglingTail('We will respond to the ca-')`), 'We will respond to the');
});

await checkAsync('fixed mode: adjacent segments carry 2s overlap and header appears once', async () => {
  const outStr = await runInOff(`(async () => {
    performance.now = () => __t;
    runQueue = async () => {};
    activeSession = 42;
    thresholdDb = -40;
    silenceMs = 1200;
    segmentMode = 'fixed';
    fixedSegmentMs = 10000;
    resetVadState();
    queue = [];
    processing = false;
    headerChunk = new Blob(['H'.repeat(1200)]);
    __v = 0.1;
    analyserRef = { fftSize: 4, getFloatTimeDomainData: (buf) => { for (let i = 0; i < buf.length; i++) buf[i] = __v; } };
    const mk = (ch) => new Blob([ch.repeat(1200)]);
    __t = 1000; vadTick(42);
    __t = 1100; vadTick(42);
    currentChunks = ['a','b','c','d','e','f','g','h','i','j'].map(mk);
    __t = 11100; vadTick(42);
    const job1 = queue[0];
    const t1 = job1 ? await job1.blob.text() : '';
    __t = 11200; currentChunks = ['k','l','m'].map(mk); vadTick(42);
    __t = 11300; vadTick(42);
    __t = 21100; vadTick(42);
    const job2 = queue[1];
    const t2 = job2 ? await job2.blob.text() : '';
    const res = { t1, t2, f1: job1 && job1.fixed, o1: job1 && job1.overlap, f2: job2 && job2.fixed, o2: job2 && job2.overlap };
    segmentMode = 'vad';
    resetVadState();
    return JSON.stringify(res);
  })()`);
  const out = JSON.parse(outStr);
  assert.equal(out.f1, true);
  assert.equal(out.o1, false);
  assert.equal(out.t1.length, 1200 * 11);
  assert.equal(out.t1.slice(0, 1200), 'H'.repeat(1200));
  assert.equal(out.t1.slice(1200, 2400), 'a'.repeat(1200));
  assert.equal(out.t1.slice(12000), 'j'.repeat(1200));
  assert.equal(out.f2, true);
  assert.equal(out.o2, true);
  assert.equal(out.t2.length, 1200 * 12);
  // 第二段 = header + 第一段尾部 8 块（c..j）+ 第二段自己的 3 块（k l m）
  assert.equal(out.t2.slice(0, 1200), 'H'.repeat(1200));
  assert.equal(out.t2.slice(1200, 2400), 'c'.repeat(1200));
  assert.equal(out.t2.slice(1200 * 8, 1200 * 9), 'j'.repeat(1200));
  assert.equal(out.t2.slice(1200 * 9, 1200 * 10), 'k'.repeat(1200));
  assert.equal(out.t2.slice(1200 * 11, 1200 * 12), 'm'.repeat(1200));
});

await checkAsync('fixed mode: processSegment strips overlap text and passes previous tail as Whisper prompt', async () => {
  const out = await runInOff(`(async () => {
    __prompts = [];
    __asr = [
      'unit 7 respond to a report of a suspicious vehicle at Fifth and Main',
      'suspicious vehicle at Fifth and Main is blocking the road code 2'
    ];
    transcribe = async (blob, cfg, signal, prompt) => { __prompts.push(prompt || ''); return __asr.shift(); };
    translateText = async (raw) => ({ translation: 'ZH:' + raw, notes: '' });
    prevTranscriptTail = '';
    subtitles = [];
    history = [];
    activeSession = 42;
    const jobA = { blob: new Blob(['x']), ts: 1, fixed: true, overlap: false };
    await processSegment(jobA, activeSession);
    const jobB = { blob: new Blob(['y']), ts: 2, fixed: true, overlap: true };
    await processSegment(jobB, activeSession);
    const out = {
      prompts: __prompts,
      raws: subtitles.map((s) => s.raw),
      zh: subtitles.map((s) => s.translated),
      prev: prevTranscriptTail
    };
    transcribe = null;
    return JSON.stringify(out);
  })()`);
  const o = JSON.parse(out);
  assert.equal(o.prompts[0], '');
  assert.match(o.prompts[1], /suspicious vehicle at Fifth and Main$/);
  assert.equal(o.raws.length, 2);
  assert.equal(o.raws[1], 'is blocking the road code 2');
  assert.equal(o.zh[1], 'ZH:is blocking the road code 2');
  assert.equal(o.prev, 'suspicious vehicle at Fifth and Main is blocking the road code 2');
});

await checkAsync('fixed mode: processSegment trims dangling tails and removes misaligned overlap', async () => {
  const out = await runInOff(`(async () => {
    __asr = [
      "It's the golden age of detectives and li-",
      'detectives and London is crawling with competitors.'
    ];
    transcribe = async () => __asr.shift();
    translateText = async (raw) => ({ translation: 'ZH:' + raw, notes: '' });
    prevTranscriptTail = '';
    subtitles = [];
    history = [];
    activeSession = 42;
    await processSegment({ blob: new Blob(['x']), ts: 1, fixed: true, overlap: false }, activeSession);
    await processSegment({ blob: new Blob(['y']), ts: 2, fixed: true, overlap: true }, activeSession);
    const out = {
      raws: subtitles.map((s) => s.raw),
      zh: subtitles.map((s) => s.translated),
      prev: prevTranscriptTail
    };
    transcribe = null;
    return JSON.stringify(out);
  })()`);
  const o = JSON.parse(out);
  assert.equal(o.raws.length, 2);
  assert.equal(o.raws[0], "It's the golden age of detectives and");
  assert.equal(o.raws[1], 'London is crawling with competitors.');
  assert.equal(o.zh[1], 'ZH:London is crawling with competitors.');
  assert.equal(o.prev, 'detectives and London is crawling with competitors.');
});

// ---------------------------------------------------------------------------
// 2) background.js：stub chrome，测 start/stop 串行与竞态
// ---------------------------------------------------------------------------
const bgState = { created: false };
const bgStore = {};
let bgListener = null;
const bgCtx = {
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  chrome: {
    storage: {
      session: {
        get: async (key) => ({ [key]: bgStore[key] }),
        set: async (obj) => Object.assign(bgStore, obj)
      }
    },
    offscreen: {
      hasDocument: async () => bgState.created,
      createDocument: async () => {
        await sleep(5);
        bgState.created = true;
      },
      closeDocument: async () => {
        await sleep(5);
        bgState.created = false;
      }
    },
    runtime: {
      onMessage: { addListener: (fn) => (bgListener = fn) },
      onInstalled: { addListener: () => {} },
      sendMessage: (msg, cb) => {
        if (typeof cb === 'function') {
          cb(undefined);
          return;
        }
        if (msg.type === 'radio:offscreen-start' || msg.type === 'radio:offscreen-stop') {
          return sleep(15).then(() => ({ ok: true }));
        }
        return Promise.resolve({ ok: true });
      }
    },
    action: { onClicked: { addListener: () => {} } },
    sidePanel: { open: async () => {}, setPanelBehavior: async () => {} },
    tabCapture: {
      getMediaStreamId: async ({ targetTabId }) => {
        if (targetTabId !== 7) throw new Error('Extension has not been invoked for the current page');
        return 'stream-for-tab-' + targetTabId;
      }
    },
    tabs: { onRemoved: { addListener: () => {} } }
  }
};
vm.createContext(bgCtx);
vm.runInContext(read('background.js'), bgCtx, { filename: 'background.js' });

const sendBgMsg = (msg) =>
  new Promise((resolve) => {
    // vm 上下文的对象原型与主 realm 不同，转成纯 JSON 后再做 deepEqual
    bgListener(msg, {}, (r) => resolve(r === undefined ? undefined : JSON.parse(JSON.stringify(r))));
  });

await checkAsync('background: start → capturing; stop→start race ends capturing; duplicate start ignored; stop → idle', async () => {
  assert.deepEqual(await sendBgMsg({ type: 'radio:start-capture', tabId: 7, tabTitle: 'Dispatch' }), { ok: true });
  await sleep(120);
  assert.equal(bgStore.captureState.status, 'capturing');
  assert.equal(bgState.created, true);

  // 竞态：停止后立刻开始
  assert.deepEqual(await sendBgMsg({ type: 'radio:stop-capture' }), { ok: true });
  assert.deepEqual(await sendBgMsg({ type: 'radio:start-capture', tabId: 7, tabTitle: 'Dispatch' }), { ok: true });
  await sleep(280);
  assert.equal(bgStore.captureState.status, 'capturing');
  assert.equal(bgState.created, true);

  // 捕获中重复 START 被忽略
  assert.deepEqual(await sendBgMsg({ type: 'radio:start-capture', tabId: 7, tabTitle: 'Dispatch' }), { ok: true });
  await sleep(80);
  assert.equal(bgStore.captureState.status, 'capturing');
  assert.equal(bgState.created, true);

  await sendBgMsg({ type: 'radio:stop-capture' });
  await sleep(200);
  assert.equal(bgStore.captureState.status, 'idle');
  assert.equal(bgState.created, false);
});

await checkAsync('background: tab without invocation yields friendly error, no offscreen left behind', async () => {
  await sendBgMsg({ type: 'radio:start-capture', tabId: 99, tabTitle: 'Other' });
  await sleep(120);
  assert.equal(bgStore.captureState.status, 'error');
  assert.match(bgStore.captureState.error, /无法捕获目标标签页/);
  assert.equal(bgState.created, false);
});

// ---------------------------------------------------------------------------
// 3) 侧边栏 DOM id 对齐 / manifest 引用
// ---------------------------------------------------------------------------
check('offscreen: config maps radioStorage keys; runtime override only accepts known fields', () => {
  const picked = JSON.parse(
    runInOff(
      'JSON.stringify(pickConfigFromStorage({ radioDeepseekKey: "sk-abc", radioDeepseekUrl: "https://api.deepseek.com/chat/completions", radioAsrModel: "small" }))'
    )
  );
  assert.equal(picked.deepseekKey, 'sk-abc');
  assert.equal(picked.deepseekUrl, 'https://api.deepseek.com/chat/completions');
  assert.equal(picked.asrModel, 'small');
  const ov = JSON.parse(runInOff('JSON.stringify(pickRuntimeOverride({ deepseekKey: "sk-xyz", evil: 1 }))'));
  assert.equal(ov.deepseekKey, 'sk-xyz');
  assert.equal(ov.evil, undefined);
  // 端口迁移：旧默认 8000 自动迁到 8010；用户自定义的其他地址不动；旧侧栏传来的 override 也迁移。
  const migrated = JSON.parse(
    runInOff(
      'JSON.stringify(pickConfigFromStorage({ radioAsrUrl: "http://127.0.0.1:8000/v1/audio/transcriptions" }))'
    )
  );
  assert.equal(migrated.asrUrl, 'http://127.0.0.1:8010/v1/audio/transcriptions');
  const custom = JSON.parse(
    runInOff(
      'JSON.stringify(pickConfigFromStorage({ radioAsrUrl: "http://127.0.0.1:9999/v1/audio/transcriptions" }))'
    )
  );
  assert.equal(custom.asrUrl, 'http://127.0.0.1:9999/v1/audio/transcriptions');
  const ovm = JSON.parse(
    runInOff('JSON.stringify(pickRuntimeOverride({ asrUrl: "http://127.0.0.1:8000/v1/audio/transcriptions" }))')
  );
  assert.equal(ovm.asrUrl, 'http://127.0.0.1:8010/v1/audio/transcriptions');
  assert.equal(picked.sourceLang, 'en');
  const ja = JSON.parse(runInOff('JSON.stringify(pickConfigFromStorage({ radioSourceLang: "ja" }))'));
  assert.equal(ja.sourceLang, 'ja');
  const badLang = JSON.parse(runInOff('JSON.stringify(pickConfigFromStorage({ radioSourceLang: "klingon" }))'));
  assert.equal(badLang.sourceLang, 'en');
  const autoLang = JSON.parse(runInOff('JSON.stringify(pickConfigFromStorage({ radioSourceLang: "auto" }))'));
  assert.equal(autoLang.sourceLang, 'auto');
  const ovLang = JSON.parse(runInOff('JSON.stringify(pickRuntimeOverride({ sourceLang: "ko" }))'));
  assert.equal(ovLang.sourceLang, 'ko');
});

await checkAsync('transcribe: sends language only for a concrete source language; auto omits it', async () => {
  const prevFetch = offCtx.fetch;
  const forms = [];
  offCtx.fetch = async (url, opts) => {
    forms.push(opts.body);
    return { ok: true, status: 200, json: async () => ({ text: 'こんにちは' }) };
  };
  try {
    await vm.runInContext(
      `(async () => {
        transcribe = __origTranscribe;
        const b = new Blob(['x']);
        const base = { asrUrl: 'http://127.0.0.1:8010/v1/audio/transcriptions', asrModel: 'small' };
        await transcribe(b, { ...base, sourceLang: 'ja' }, undefined, '');
        await transcribe(b, { ...base, sourceLang: 'auto' }, undefined, '');
        await transcribe(b, { ...base, sourceLang: 'en' }, undefined, '');
        transcribe = null;
      })()`,
      offCtx
    );
  } finally {
    offCtx.fetch = prevFetch;
  }
  assert.equal(forms.length, 3);
  assert.equal(forms[0].get('language'), 'ja');
  assert.equal(forms[1].get('language'), null);
  assert.equal(forms[2].get('language'), 'en');
  assert.equal(forms[0].get('model'), 'small');
});

check('sidepanel: every id used via $() exists in sidepanel.html', () => {
  const html = read('sidepanel.html');
  const js = read('radio-panel.js');
  const htmlIds = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  const refs = new Set([...js.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]));
  const missing = [...refs].filter((id) => !htmlIds.has(id));
  assert.deepEqual(missing, []);
  for (const cls of ['sub-time', 'sub-raw', 'sub-badge', 'sub-zh', 'sub-notes', 'sub-item']) {
    assert.match(html, new RegExp('class="' + cls + '"'));
  }
});
check('translate: salvage JSON translation from reasoning_content', () => {
  const r = JSON.parse(
    runInOff('JSON.stringify(extractTranslationFromReasoning(`想了半天 { "translation": "收到，去仓库", "notes": "10-4=收到" } 完事`))')
  );
  assert.equal(r.translation, '收到，去仓库');
  assert.equal(r.notes, '10-4=收到');
  assert.equal(runInOff('JSON.stringify(extractTranslationFromReasoning("no json here"))'), 'null');
});

check('system prompt carries session guide; user message carries summary, pairs and interjections', () => {
  const p = runInOff(`buildSystemPrompt('推理游戏实况，旁白自嘲')`);
  assert.match(p, /本会话背景/);
  assert.match(p, /推理游戏实况，旁白自嘲/);
  const u = runInOff(
    `buildUserMessage('Next line', { summary: '摘要ABC', pairs: [{ rawEn: 'Hello', zh: '你好' }], interjections: [{ question: '谁是主角？', answer: 'InkSpark' }] })`
  );
  assert.match(u, /摘要ABC/);
  assert.match(u, /InkSpark/);
  assert.match(u, /EN: Hello/);
  assert.match(u, /ZH: 你好/);
  assert.match(u, /Next line/);
});

check('config: historyCount default 6 and clamped to 0..12; summaryMode off honored', () => {
  const r = JSON.parse(
    runInOff(`(() => {
      const def = DEFAULT_CONFIG.historyCount;
      config = { ...DEFAULT_CONFIG, historyCount: 99, summaryMode: 'off' };
      syncRuntimeConfig();
      const off = summaryMode;
      config = { ...DEFAULT_CONFIG, historyCount: -3, summaryMode: 'weird' };
      syncRuntimeConfig();
      const res = { def, hi: 12, lo: 0, off, mode: summaryMode };
      config = { ...DEFAULT_CONFIG };
      syncRuntimeConfig();
      return JSON.stringify(res);
    })()`)
  );
  // hi/lo 用实际 clamp 结果校验
  const r2 = JSON.parse(
    runInOff(`(() => {
      config = { ...DEFAULT_CONFIG, historyCount: 99 };
      syncRuntimeConfig();
      const hi = historyCount;
      config = { ...DEFAULT_CONFIG, historyCount: -3 };
      syncRuntimeConfig();
      const lo = historyCount;
      config = { ...DEFAULT_CONFIG };
      syncRuntimeConfig();
      return JSON.stringify({ hi, lo });
    })()`)
  );
  assert.equal(r.def, 6);
  assert.equal(r.off, 'off');
  assert.equal(r.mode, 'auto');
  assert.equal(r2.hi, 12);
  assert.equal(r2.lo, 0);
});

check('maxTokens: default 8000, clamped to 256..32768, mapped from storage', () => {
  const r = JSON.parse(
    runInOff(`JSON.stringify({
      def: DEFAULT_CONFIG.maxTokens,
      hi: clampMaxTokens(999999),
      lo: clampMaxTokens(1),
      bad: clampMaxTokens('abc'),
      str: clampMaxTokens('12000'),
      picked: pickConfigFromStorage({ radioMaxTokens: 1234 }).maxTokens,
      pickedHi: pickConfigFromStorage({ radioMaxTokens: 999999 }).maxTokens,
      pickedBad: pickConfigFromStorage({ radioMaxTokens: 'abc' }).maxTokens,
      ov: pickRuntimeOverride({ maxTokens: 4321 }).maxTokens
    })`)
  );
  assert.equal(r.def, 8000);
  assert.equal(r.hi, 32768);
  assert.equal(r.lo, 256);
  assert.equal(r.bad, 8000);
  assert.equal(r.str, 12000);
  assert.equal(r.picked, 1234);
  assert.equal(r.pickedHi, 32768);
  assert.equal(r.pickedBad, 8000);
  assert.equal(r.ov, 4321);
});

await checkAsync('translate: uses maxTokens from config, doubles once on empty content, capped at 32768', async () => {
  const prevFetch = offCtx.fetch;
  const calls = [];
  runInOff('globalThis.__mtPrevTranslate = translateText; translateText = __origTranslateText;');
  offCtx.fetch = async (url, opts) => {
    calls.push(JSON.parse(opts.body));
    const content = calls.length === 2 ? '{"translation":"你好","notes":""}' : '';
    return { ok: true, status: 200, json: async () => ({ choices: [{ finish_reason: 'length', message: { content } }] }) };
  };
  try {
    const r = JSON.parse(
      await runInOff(`(async () => {
        const out = await translateText('Hello', [], { deepseekKey: 'sk-test', deepseekModel: 'deepseek-chat', maxTokens: 900 }, undefined);
        return JSON.stringify(out);
      })()`)
    );
    assert.equal(r.translation, '你好');
  } finally {
    offCtx.fetch = prevFetch;
  }
  assert.equal(calls.length, 2);
  assert.equal(calls[0].max_tokens, 900);
  assert.equal(calls[1].max_tokens, 1800);

  // 上限：预算已经是 32768 时不再重试，直接报错并提示去设置里调大
  const capCalls = [];
  offCtx.fetch = async (url, opts) => {
    capCalls.push(JSON.parse(opts.body));
    return { ok: true, status: 200, json: async () => ({ choices: [{ finish_reason: 'length', message: { content: '' } }] }) };
  };
  try {
    let message = '';
    try {
      await runInOff(`translateText('Hello', [], { deepseekKey: 'sk-test', deepseekModel: 'deepseek-chat', maxTokens: 32768 }, undefined)`);
    } catch (e) {
      message = e.message;
    }
    assert.equal(capCalls.length, 1);
    assert.equal(capCalls[0].max_tokens, 32768);
    assert.match(message, /max_tokens=32768/);
    assert.match(message, /最大输出 tokens/);
  } finally {
    offCtx.fetch = prevFetch;
  }
  runInOff('translateText = globalThis.__mtPrevTranslate; delete globalThis.__mtPrevTranslate;');
});

await checkAsync('RadioSessions: session CRUD, upsert by id, context assembly (memory fallback)', async () => {
  assert.equal(runInOff('typeof RadioSessions'), 'object');
  const res = JSON.parse(
    await runInOff(`(async () => {
      const s = await RadioSessions.createSession({ guidePrompt: 'Guide G' });
      await RadioSessions.upsertMessage(s.id, { id: 'm1', role: 'translation', rawEn: 'Hello', zh: '', status: 'pending', ts: 1 });
      await RadioSessions.upsertMessage(s.id, { id: 'm1', role: 'translation', rawEn: 'Hello', zh: '你好', status: 'done', ts: 1 });
      for (let i = 2; i <= 4; i++) await RadioSessions.upsertMessage(s.id, { id: 'm' + i, role: 'translation', rawEn: 'E' + i, zh: 'Z' + i, status: 'done', ts: i });
      await RadioSessions.upsertMessage(s.id, { role: 'interjection', content: '谁是主角？' });
      await RadioSessions.upsertMessage(s.id, { role: 'assistant', content: 'InkSpark' });
      await RadioSessions.upsertMessage(s.id, { id: 'm5', role: 'translation', rawEn: 'Late', zh: '', status: 'error' });
      const msgs = await RadioSessions.listMessages(s.id);
      const ctx = await RadioSessions.getContext(s.id, { maxPairs: 2 });
      await RadioSessions.updateSession(s.id, { summary: 'SUMMARY' });
      const ctx2 = await RadioSessions.getContext(s.id, { maxPairs: 2 });
      const list = await RadioSessions.listSessions();
      await RadioSessions.clearMessages(s.id);
      const afterClear = await RadioSessions.getContext(s.id, { maxPairs: 2 });
      await RadioSessions.deleteSession(s.id);
      const gone = await RadioSessions.getSession(s.id);
      return JSON.stringify({ count: msgs.length, seqs: msgs.map(m => m.seq), ctx, ctx2, sessions: list.length, afterClear, gone });
    })()`)
  );
  assert.equal(res.count, 7);
  assert.deepEqual(res.seqs, [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(res.ctx.guidePrompt, 'Guide G');
  assert.deepEqual(res.ctx.pairs.map((p) => p.rawEn), ['E3', 'E4']);
  assert.equal(res.ctx.interjections[0].question, '谁是主角？');
  assert.equal(res.ctx.interjections[0].answer, 'InkSpark');
  assert.equal(res.ctx.summary, '');
  assert.equal(res.ctx2.summary, 'SUMMARY');
  assert.ok(res.sessions >= 1);
  assert.deepEqual(res.afterClear.pairs, []);
  assert.equal(res.afterClear.summary, '');
  assert.equal(res.gone, null);
});

check('interjection: prompt carries guide, summary, pairs and the question', () => {
  const out = JSON.parse(
    runInOff(`JSON.stringify(buildInterjectionMessages('BOLO 是什么意思？', { guidePrompt: 'G-ask', summary: 'S-ask', pairs: [{ rawEn: 'Prev E', zh: '前一句' }] }, 'G-ask'))`)
  );
  assert.equal(out[0].role, 'system');
  assert.equal(out[1].role, 'user');
  assert.equal(out[1].content, 'BOLO 是什么意思？');
  const sys = out[0].content;
  assert.match(sys, /G-ask/);
  assert.match(sys, /S-ask/);
  assert.match(sys, /Prev E/);
  assert.match(sys, /前一句/);
});

check('translate: resolveChatEndpoint corrects anthropic URLs and keeps custom URLs', () => {
  const r = JSON.parse(
    runInOff(`JSON.stringify([
      resolveChatEndpoint({ deepseekUrl: 'https://api.deepseek.com/anthropic' }),
      resolveChatEndpoint({ deepseekUrl: 'https://api.deepseek.com/chat/completions' }),
      resolveChatEndpoint({ deepseekUrl: 'http://localhost:9000/v1/chat/completions' }),
      resolveChatEndpoint({})
    ])`)
  );
  assert.deepEqual(r, [
    'https://api.deepseek.com/chat/completions',
    'https://api.deepseek.com/chat/completions',
    'http://localhost:9000/v1/chat/completions',
    'https://api.deepseek.com/chat/completions'
  ]);
});

await checkAsync('interjection: listener rejects when not capturing / busy / empty question', async () => {
  const askOffscreen = (msg) =>
    new Promise((resolve) => {
      offMessageListeners[0](msg, {}, (res) => resolve(JSON.parse(JSON.stringify(res))));
    });
  runInOff('capturingActive = false; interjectionBusy = false;');
  let r = await askOffscreen({ type: 'radio:ask', question: 'hi' });
  assert.deepEqual(r, { ok: false, error: '未在监听中，无法插话' });
  runInOff('capturingActive = true; interjectionBusy = true;');
  r = await askOffscreen({ type: 'radio:ask', question: 'hi' });
  assert.deepEqual(r, { ok: false, error: '上一条插话还在回答中，请稍候' });
  runInOff('capturingActive = true; interjectionBusy = false;');
  r = await askOffscreen({ type: 'radio:ask', question: '   ' });
  assert.deepEqual(r, { ok: false, error: '问题不能为空' });
  runInOff('capturingActive = false;');
});

await checkAsync('interjection: aborts the in-flight translation, answers with session context, then re-queues the translation', async () => {
  const st = { calls: [] };
  offCtx.fetch = (url, opts) => {
    st.calls.push({ url, body: JSON.parse(opts.body) });
    if (st.calls.length === 1) {
      return new Promise((resolve, reject) => {
        opts.signal.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      });
    }
    const content = st.calls.length === 2 ? '主角是 InkSpark' : '{"translation":"你好世界","notes":""}';
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) });
  };
  offCtx.__fetchState = st;
  const base = messages.length;
  try {
    const raw = await runInOff(`(async () => {
      config = { ...DEFAULT_CONFIG, deepseekKey: 'sk-test' };
      summaryMode = 'auto'; historyCount = 6;
      activeSession = 77; capturingActive = true;
      queue = []; processing = false; interjectionBusy = false; interjectionWaiters = []; translationController = null;
      runQueue = __origRunQueue;
      const s = await RadioSessions.createSession({ guidePrompt: 'G-ask' });
      await RadioSessions.updateSession(s.id, { summary: 'SUM-ASK' });
      await RadioSessions.upsertMessage(s.id, { id: 'tm1', role: 'translation', rawEn: 'Prev line', zh: '上一句', status: 'done', ts: 1 });
      const item = { id: 'sub-x', ts: 1, raw: 'Hello', translated: '', notes: '', status: 'pending', error: '', sessionId: s.id, mode: 'radio' };
      const job = { blob: null, ts: 1, fixed: false, overlap: false, resume: { item, raw: 'Hello' } };
      const __ot = __origTranslateText;
      translateText = async function (...a) {
        return await __ot.apply(null, a);
      };
      let __p1err = null;
      const p1 = processSegment(job, 77).catch((e) => { __p1err = e; throw e; });
      for (let i = 0; i < 100 && __fetchState.calls.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
      const controller = translationController;
      if (!controller) {
        await p1.catch(() => {});
        throw new Error('translation controller was not set; calls=' + __fetchState.calls.length + '; p1err=' + (__p1err && __p1err.message));
      }
      interjectionBusy = true;
      const pAsk = runInterjection({ id: 'ask-1', question: '谁是主角？', sessionId: s.id });
      const aborted = controller.signal.aborted;
      const reason = controller.signal.reason;
      await p1;
      const requeued = queue.length;
      const requeuedRaw = queue[0] && queue[0].resume ? queue[0].resume.raw : '';
      await pAsk;
      releaseInterjection();
      await runQueue();
      return JSON.stringify({ aborted, reason, requeued, requeuedRaw });
    })()`);
    const r = JSON.parse(raw);
    assert.equal(r.aborted, true);
    assert.equal(r.reason, 'interjection');
    assert.equal(r.requeued, 1);
    assert.equal(r.requeuedRaw, 'Hello');
    assert.equal(st.calls.length, 3);
    // 第 2 次调用是插话：带着会话提示词、摘要、最近双语和问题本身
    const askCall = st.calls[1];
    assert.equal(askCall.url, 'https://api.deepseek.com/chat/completions');
    assert.equal(askCall.body.messages[1].content, '谁是主角？');
    const sys = askCall.body.messages[0].content;
    assert.match(sys, /G-ask/);
    assert.match(sys, /SUM-ASK/);
    assert.match(sys, /Prev line/);
    assert.match(sys, /上一句/);
    // 第 3 次调用是重试的翻译：仍是原来的英文片段，没有重新转写
    assert.equal(st.calls[2].body.messages[1].content.includes('Hello'), true);
    assert.equal(st.calls[2].body.max_tokens, 8000);
    const after = messages.slice(base);
    const ask = after.filter((m) => m.type === 'radio:interjection');
    assert.equal(ask.length, 1);
    assert.equal(ask[0].status, 'done');
    assert.equal(ask[0].answer, '主角是 InkSpark');
    assert.equal(ask[0].id, 'ask-1');
    const subs = after.filter((m) => m.type === 'radio:subtitle' && m.item && m.item.id === 'sub-x');
    assert.ok(subs.length >= 1);
    const last = subs[subs.length - 1].item;
    assert.equal(last.status, 'done');
    assert.equal(last.translated, '你好世界');
  } finally {
    offCtx.fetch = undefined;
    runInOff('translateText = __origTranslateText; capturingActive = false; activeSession = 0; queue = []; processing = false; interjectionBusy = false; interjectionWaiters = []; translationController = null;');
  }
});

await checkAsync('interjection: translation queue waits until the interjection finishes', async () => {
  const r = JSON.parse(
    await runInOff(`(async () => {
      interjectionBusy = true; interjectionWaiters = [];
      let resumed = false;
      waitForInterjection().then(() => { resumed = true; });
      const before = resumed;
      await Promise.resolve();
      const stillBefore = resumed;
      releaseInterjection();
      await new Promise((r) => setTimeout(r, 0));
      return JSON.stringify({ before, stillBefore, resumed, busy: interjectionBusy });
    })()`)
  );
  assert.deepEqual(r, { before: false, stillBefore: false, resumed: true, busy: false });
});

await checkAsync('postChat: AbortError while reading response body propagates instead of becoming invalid JSON', async () => {
  let call = 0;
  offCtx.fetch = async () => {
    call++;
    if (call === 1) {
      return {
        ok: true,
        status: 200,
        json: async () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          throw e;
        }
      };
    }
    if (call === 2) {
      return {
        ok: false,
        status: 403,
        text: async () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          throw e;
        }
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('bad json');
      }
    };
  };
  try {
    const r = JSON.parse(
      await runInOff(`(async () => {
        const out = {};
        try { await postChat('http://x', {}, 'k'); out.jsonAbort = ''; } catch (e) { out.jsonAbort = e.name; }
        try { await postChat('http://x', {}, 'k'); out.textAbort = ''; } catch (e) { out.textAbort = e.name; }
        try { await postChat('http://x', {}, 'k'); out.badJson = ''; } catch (e) { out.badJson = e.message; }
        return JSON.stringify(out);
      })()`)
    );
    assert.equal(r.jsonAbort, 'AbortError');
    assert.equal(r.textAbort, 'AbortError');
    assert.match(r.badJson, /^DeepSeek 接口返回的不是合法 JSON（HTTP 200，Content-Type: 未知/);
  } finally {
    offCtx.fetch = undefined;
  }
});

await checkAsync('postChat: transient non-JSON 200 response is retried once and then succeeds', async () => {
  let call = 0;
  offCtx.fetch = async () => {
    call++;
    if (call === 1) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'text/html' },
        clone: () => ({ text: async () => '<html>502 Bad Gateway</html>' }),
        json: async () => {
          throw new SyntaxError('bad json');
        }
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      clone: () => ({ text: async () => '' }),
      json: async () => ({ choices: [{ message: { content: '{"translation":"ok","notes":""}' } }] })
    };
  };
  try {
    const r = JSON.parse(
      await runInOff(
        "postChat('http://x', {}, 'k').then((d) => JSON.stringify({ content: d.choices[0].message.content }))"
      )
    );
    assert.equal(call, 2);
    assert.equal(r.content, '{"translation":"ok","notes":""}');
  } finally {
    offCtx.fetch = undefined;
  }
});

await checkAsync('postChat: body-read TypeError after abort is treated as AbortError, not invalid JSON', async () => {
  const r = JSON.parse(
    await runInOff(`(async () => {
      const ctrl = new AbortController();
      fetch = async () => ({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        clone: () => ({ text: async () => '' }),
        json: async () => { ctrl.abort('interjection'); throw new TypeError('Failed to fetch'); }
      });
      try {
        await postChat('http://x', {}, 'k', ctrl.signal);
        return JSON.stringify({ name: 'NO_ERROR' });
      } catch (e) {
        return JSON.stringify({ name: e.name, reason: e.reason || '' });
      } finally {
        fetch = undefined;
      }
    })()`)
  );
  assert.equal(r.name, 'AbortError');
  assert.equal(r.reason, 'interjection');
});

await checkAsync('postChat: 4xx is not retried', async () => {
  let call = 0;
  offCtx.fetch = async () => {
    call++;
    return {
      ok: false,
      status: 400,
      text: async () => JSON.stringify({ error: { message: 'Bad Request' } })
    };
  };
  try {
    let msg = '';
    try {
      await runInOff("postChat('http://x', {}, 'k')");
    } catch (e) {
      msg = String(e && e.message);
    }
    assert.equal(call, 1);
    assert.match(msg, /DeepSeek 接口返回 400：Bad Request/);
  } finally {
    offCtx.fetch = undefined;
  }
});

check('connection test: deriveHealthUrl maps transcription endpoints to /health', () => {
  assert.equal(runInOff("deriveHealthUrl('http://127.0.0.1:8010/v1/audio/transcriptions')"), 'http://127.0.0.1:8010/health');
  assert.equal(runInOff("deriveHealthUrl('https://example.com/asr/v1/audio/transcriptions/')"), 'https://example.com/asr/health');
  assert.equal(runInOff("deriveHealthUrl('http://127.0.0.1:8010/api/v1/audio/transcriptions?x=1')"), 'http://127.0.0.1:8010/api/health');
  assert.equal(runInOff("deriveHealthUrl('not a url')"), '');
  assert.equal(runInOff("deriveHealthUrl('')"), 'http://127.0.0.1:8010/health');
});

await checkAsync('connection test: probeWhisper reports health, default language and loaded models', async () => {
  const calls = [];
  offCtx.fetch = async (url, opts) => {
    calls.push({ url: String(url), method: opts && opts.method });
    if (String(url).includes(':9999/')) {
      return { ok: false, status: 404, json: async () => ({ detail: 'Not Found' }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ status: 'ok', default_model: 'small', default_language: 'auto', loaded_models: ['small'] })
    };
  };
  try {
    const ok = JSON.parse(
      await runInOff("probeWhisper('http://127.0.0.1:8010/v1/audio/transcriptions').then((r) => JSON.stringify(r))")
    );
    assert.equal(ok.ok, true);
    assert.equal(ok.url, 'http://127.0.0.1:8010/health');
    assert.equal(ok.status, 200);
    assert.equal(ok.defaultLanguage, 'auto');
    assert.equal(ok.defaultModel, 'small');
    assert.deepEqual(ok.loadedModels, ['small']);
    assert.equal(calls[0].method, 'GET');

    const bad = JSON.parse(
      await runInOff("probeWhisper('http://127.0.0.1:9999/v1/audio/transcriptions').then((r) => JSON.stringify(r))")
    );
    assert.equal(bad.ok, false);
    assert.equal(bad.status, 404);
    assert.match(bad.error, /HTTP 404/);
    assert.match(bad.error, /Not Found/);

    const invalid = JSON.parse(
      await runInOff("probeWhisper('not a url').then((r) => JSON.stringify(r))")
    );
    assert.equal(invalid.ok, false);
    assert.match(invalid.error, /不是合法的 URL/);

    offCtx.fetch = async () => {
      throw new TypeError('Failed to fetch');
    };
    const down = JSON.parse(
      await runInOff("probeWhisper('http://127.0.0.1:8010/v1/audio/transcriptions').then((r) => JSON.stringify(r))")
    );
    assert.equal(down.ok, false);
    assert.match(down.error, /连不上/);
  } finally {
    offCtx.fetch = undefined;
  }
});

await checkAsync('connection test: probeDeepseek reports request model and the model field returned by the API', async () => {
  const calls = [];
  offCtx.fetch = async (url, opts) => {
    calls.push({ url: String(url), auth: opts.headers.Authorization, body: JSON.parse(opts.body) });
    if (calls.length === 1) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ model: 'deepseek-flash', choices: [{ message: { content: 'pong' } }] })
      };
    }
    return { ok: false, status: 401, text: async () => '{"error":{"message":"bad key"}}' };
  };
  try {
    const ok = JSON.parse(
      await runInOff(
        "probeDeepseek({ deepseekUrl: 'https://api.deepseek.com/anthropic', deepseekKey: 'sk-test-123', deepseekModel: 'deepseek-flash' }).then((r) => JSON.stringify(r))"
      )
    );
    assert.equal(ok.ok, true);
    assert.equal(ok.url, 'https://api.deepseek.com/chat/completions');
    assert.equal(ok.model, 'deepseek-flash');
    assert.equal(ok.returnedModel, 'deepseek-flash');
    assert.equal(calls[0].auth, 'Bearer sk-test-123');
    assert.equal(calls[0].body.model, 'deepseek-flash');
    assert.equal(calls[0].body.stream, false);
    assert.ok(calls[0].body.max_tokens <= 16);

    const bad = JSON.parse(
      await runInOff(
        "probeDeepseek({ deepseekUrl: 'https://api.deepseek.com/chat/completions', deepseekKey: 'sk-test-123', deepseekModel: 'deepseek-flash' }).then((r) => JSON.stringify(r))"
      )
    );
    assert.equal(bad.ok, false);
    assert.equal(bad.model, 'deepseek-flash');
    assert.match(bad.error, /401/);
    assert.match(bad.error, /bad key/);
    assert.equal(calls[1].body.model, 'deepseek-flash');

    const noKey = JSON.parse(
      await runInOff(
        "(async () => { const prevResolve = resolveDeepseekKey; resolveDeepseekKey = async () => ''; try { return JSON.stringify(await probeDeepseek({ deepseekUrl: 'https://api.deepseek.com/chat/completions', deepseekKey: '', deepseekModel: 'deepseek-chat' })); } finally { resolveDeepseekKey = prevResolve; } })()"
      )
    );
    assert.equal(noKey.ok, false);
    assert.match(noKey.error, /未配置 DeepSeek API Key/);
  } finally {
    offCtx.fetch = undefined;
  }
});

check('manifest: JSON valid and referenced files exist', () => {
  const m = JSON.parse(read('manifest.json'));
  assert.equal(m.manifest_version, 3);
  const refs = [m.background.service_worker, m.side_panel.default_path, ...Object.values(m.icons), ...Object.values(m.action.default_icon)];
  for (const r of refs) assert.ok(fs.existsSync(path.join(ROOT, r)), 'missing ' + r);
  assert.ok(Number(m.minimum_chrome_version) >= 116);
  const offHtml = read('radio-offscreen.html');
  for (const r of [...offHtml.matchAll(/(?:src|href)="([^"]+)"/g)].map((x) => x[1])) {
    assert.ok(fs.existsSync(path.join(ROOT, r)), 'offscreen.html references missing ' + r);
  }
});

console.log(passed + ' checks passed' + (process.exitCode ? ' (with failures)' : ''));
