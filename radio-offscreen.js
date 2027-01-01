// offscreen.js — 音频抓取、本地回放、VAD、切片、Whisper 转写、DeepSeek 翻译
// 运行在 offscreen document 中（有完整的 DOM / Web Audio / MediaRecorder / fetch）。

// 术语数据由先加载的 radio-terms.js 挂在 globalThis.RADIO_TERMS 上。
// 必须放在文件最顶部：如果放在文件后段，前面任何一处同步异常都会让这个 const 停在
// TDZ（未初始化），之后调用 buildSystemPrompt 时就会报 "Cannot access 'TERM_DATA' before initialization"。
const TERM_DATA =
  (typeof globalThis !== 'undefined' && globalThis.RADIO_TERMS) || {
    tenCodes: [],
    responseCodes: [],
    terms: [],
    disclaimer: ''
  };

const DEFAULT_ASR_URL = 'http://127.0.0.1:8010/v1/audio/transcriptions';
// 旧默认地址：8000 上 whisper 的 127.0.0.1 监听与 civ_mcp 的 0.0.0.0 监听重叠，
// 浏览器请求偶发被 civ_mcp 接走返回 404；读到旧默认地址时自动迁到 8010。
const LEGACY_DEFAULT_ASR_URL = 'http://127.0.0.1:8000/v1/audio/transcriptions';

// 源语言（Whisper 识别语言）：'auto' = 不发送 language，由 Whisper 自动检测；默认英语。
// 英语走「美国警用无线电术语解读」提示词，其他语言走通用「翻译为中文」提示词。
const SOURCE_LANGUAGES = {
  en: '英语',
  zh: '中文',
  ja: '日语',
  ko: '韩语',
  fr: '法语',
  de: '德语',
  es: '西班牙语',
  pt: '葡萄牙语',
  it: '意大利语',
  ru: '俄语',
  ar: '阿拉伯语',
  hi: '印地语',
  th: '泰语',
  vi: '越南语',
  id: '印尼语',
  tr: '土耳其语',
  nl: '荷兰语',
  pl: '波兰语',
  auto: '自动检测'
};

function normalizeSourceLang(v) {
  const s = String(v === undefined || v === null ? '' : v).trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(SOURCE_LANGUAGES, s) ? s : 'en';
}

function sourceLangName(code) {
  return SOURCE_LANGUAGES[normalizeSourceLang(code)] || '英语';
}

const DEFAULT_CONFIG = {
  asrUrl: DEFAULT_ASR_URL,
  asrModel: 'small',
  sourceLang: 'en',
  deepseekUrl: 'https://api.deepseek.com/chat/completions',
  deepseekKey: '',
  deepseekModel: 'deepseek-chat',
  // 翻译请求的最大输出 token 数（包含推理模型的思考内容）。推理型模型（如 deepseek-flash）
  // 思考较长时会把额度耗尽、content 为空；这里改成可配置，不再写死 600/2000。
  maxTokens: 8000,
  thresholdDb: -40,
  silenceMs: 1200,
  historyCount: 6,
  // 上下文截断策略：'auto' = 会话摘要 + 最近 historyCount 条；'off' = 不带摘要，只带最近 historyCount 条
  summaryMode: 'auto',
  // 切段模式：'vad' = 电台模式（静音 silenceMs 后切段）；'fixed' = 视频模式（每 fixedSegmentMs 切一段）
  segmentMode: 'vad',
  fixedSegmentMs: 10000
};

const MAX_TOKENS_LIMIT = 32768; // 单次请求的输出上限（含推理模型的思考 token）

function clampMaxTokens(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return DEFAULT_CONFIG.maxTokens;
  return Math.min(MAX_TOKENS_LIMIT, Math.max(256, Math.round(n)));
}

const MAX_SUBTITLES = 120;
const MAX_QUEUE = 8;
const CHUNK_MS = 250; // MediaRecorder timeslice：每 250ms 产出一个 webm cluster
const PREBUFFER_CHUNKS = 2; // 预卷 500ms，避免吃掉句首
const FIXED_OVERLAP_CHUNKS = 8; // 视频模式相邻段重叠 8 × 250ms = 2s，窗口边界切词时多兜一点
const MAX_OVERLAP_WORDS = 20; // 文本去重时上一段参与比对的尾部词数
const HALLUCINATION_EXACT = new Set([
  'thank you',
  'thank you very much',
  'thank you for watching',
  'thanks for watching',
  'thanks',
  'please subscribe',
  'subscribe',
  'like and subscribe',
  'please like and subscribe',
  'bye',
  'bye bye',
  'you',
  'music',
  'applause',
  'silence',
  'blank audio',
  'laughter',
  'crosstalk',
  'inaudible',
  'no speech',
  'the end',
  // 多语言模式下常见的字幕片尾幻觉
  '谢谢观看',
  '感谢观看',
  '感谢收看',
  '谢谢收看',
  '请订阅',
  '点赞订阅',
  'ご視聴ありがとうございました',
  'チャンネル登録お願いします'
]);

let config = { ...DEFAULT_CONFIG };

// 音频上下文与录制资源
let audioContextRef = null;
let mediaStreamRef = null;
let recorderRef = null;
let sourceRef = null;
let analyserRef = null;
let vadBuf = null;
let vadTimer = null;

// VAD 运行状态
let thresholdDb = -40;
let silenceMs = 1200;
let historyCount = 6;
let summaryMode = 'auto';
let levelDb = -100;
let smoothDb = -100;
let speaking = false;
let aboveCount = 0;
let silentSince = 0;
let headerChunk = null;
let preBuffer = [];
let currentChunks = [];
let lastLevelBroadcast = 0;
// 切段模式运行状态
let segmentMode = 'vad';
let fixedSegmentMs = 10000;
let segmentStartedAt = 0; // 当前固定窗口的起点（ms，performance.now 时基）；0 表示尚未开始
let segmentHasVoice = false; // 当前固定窗口内是否检测到过人声（连续 2 次高于阈值）
let fixedOverlapChunks = []; // 视频模式：上一窗口尾部 chunks，会放在下一段音频开头做重叠
let prevTranscriptTail = ''; // 视频模式：上一窗口的原始转写，作为下一段 Whisper 的 prompt 并用于文本去重

// 会话 / 队列状态
let sessionCounter = 0;
let activeSession = 0;
let capturingActive = false;
let processing = false;
let queue = [];
let history = [];
let currentController = null;
let controlChain = Promise.resolve();
// 插话纠错：监听中用户插问一句（纠错 / 确认），会抢占当前正在进行的翻译请求（不打断 ASR，
// 转写很快），回答广播给侧栏；插话进行中，翻译队列会等它答完再继续，避免两条回复抢路。
let translationController = null; // 只指向翻译阶段的 controller（插话时只打断它）
let interjectionBusy = false;
let interjectionWaiters = [];
let askController = null;

// 字幕持久化
let subtitles = [];
let subtitleSeq = 0;
let persistChain = Promise.resolve();

function clampNumber(value, min, max, fallback) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function broadcast(msg) {
  try {
    chrome.runtime.sendMessage(msg, () => {
      void chrome.runtime.lastError;
    });
  } catch (e) {
    /* ignore */
  }
}

// 串行化 start / stop，避免连续点击导致两路 getUserMedia 并存
function enqueueControl(task) {
  const run = controlChain.then(task, task);
  controlChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

// 持久化到 chrome.storage.local 时使用带 radio 前缀的键，避免与侧边栏主设置的键冲突。
const STORAGE_KEYS = {
  radioAsrUrl: 'asrUrl',
  radioAsrModel: 'asrModel',
  radioSourceLang: 'sourceLang',
  radioDeepseekUrl: 'deepseekUrl',
  radioDeepseekKey: 'deepseekKey',
  radioDeepseekModel: 'deepseekModel',
  radioMaxTokens: 'maxTokens',
  radioThresholdDb: 'thresholdDb',
  radioSilenceMs: 'silenceMs',
  radioHistoryCount: 'historyCount',
  radioSummaryMode: 'summaryMode',
  radioSegmentMode: 'segmentMode',
  radioFixedSegmentMs: 'fixedSegmentMs'
};

function normalizeAsrUrl(url) {
  const s = String(url === undefined || url === null ? '' : url).trim();
  return s === LEGACY_DEFAULT_ASR_URL ? DEFAULT_ASR_URL : s;
}

function pickConfigFromStorage(data) {
  const out = { ...DEFAULT_CONFIG };
  if (data && typeof data === 'object') {
    for (const [sk, ck] of Object.entries(STORAGE_KEYS)) {
      if (data[sk] !== undefined) out[ck] = data[sk];
    }
  }
  out.asrUrl = normalizeAsrUrl(out.asrUrl);
  out.sourceLang = normalizeSourceLang(out.sourceLang);
  out.maxTokens = clampMaxTokens(out.maxTokens);
  return out;
}

let lastConfigLoadError = '';

// 只从外部消息里挑出已知的配置字段（camelCase），不接受任意键。
function pickRuntimeOverride(override) {
  const out = {};
  if (!override || typeof override !== 'object') return out;
  for (const ck of Object.values(STORAGE_KEYS)) {
    if (override[ck] !== undefined) out[ck] = override[ck];
  }
  if (out.asrUrl !== undefined) out.asrUrl = normalizeAsrUrl(out.asrUrl);
  if (out.sourceLang !== undefined) out.sourceLang = normalizeSourceLang(out.sourceLang);
  if (out.maxTokens !== undefined) out.maxTokens = clampMaxTokens(out.maxTokens);
  return out;
}

async function loadConfig() {
  lastConfigLoadError = '';
  try {
    const data = await chrome.storage.local.get(Object.keys(STORAGE_KEYS));
    config = pickConfigFromStorage(data);
    if (data && String(data.radioAsrUrl || '').trim() === LEGACY_DEFAULT_ASR_URL) {
      try {
        await chrome.storage.local.set({ radioAsrUrl: config.asrUrl });
      } catch (e) {
        /* 写回失败不阻塞本次使用新地址 */
      }
    }
  } catch (e) {
    lastConfigLoadError = String((e && e.message) || e);
  }
  syncRuntimeConfig();
  return config;
}

// 当前选中的会话 id（侧栏写入 storage.local；没有会话时返回空串）
async function readActiveSessionId() {
  try {
    const got = await chrome.storage.local.get('radioActiveSessionId');
    return got && got.radioActiveSessionId ? String(got.radioActiveSessionId) : '';
  } catch (e) {
    return '';
  }
}

function nowMs() {
  return typeof performance !== 'undefined' && performance && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function syncRuntimeConfig() {
  thresholdDb = clampNumber(config.thresholdDb, -90, -10, DEFAULT_CONFIG.thresholdDb);
  silenceMs = clampNumber(config.silenceMs, 500, 5000, DEFAULT_CONFIG.silenceMs);
  historyCount = clampNumber(config.historyCount, 0, 12, DEFAULT_CONFIG.historyCount);
  summaryMode = config.summaryMode === 'off' ? 'off' : 'auto';
  fixedSegmentMs = clampNumber(config.fixedSegmentMs, 3000, 60000, DEFAULT_CONFIG.fixedSegmentMs);
  const mode = config.segmentMode === 'fixed' ? 'fixed' : 'vad';
  if (mode !== segmentMode) {
    // 切换切段方式：清空未完成的片段，从下一个窗口重新开始计时
    segmentMode = mode;
    segmentStartedAt = 0;
    segmentHasVoice = false;
    aboveCount = 0;
    silentSince = 0;
    speaking = false;
    currentChunks = [];
    fixedOverlapChunks = [];
    prevTranscriptTail = '';
  }
}

// ---------------------------------------------------------------------------
// 消息入口：放在顶层靠前的位置，保证即使后面某段初始化代码出问题，
// 监听器也已经注册，能把真实错误通过 sendResponse 回给 background。
// （函数声明会提升；DEFAULT_CONFIG 等 const 已在上面初始化完毕。）
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;
  if (sender && sender.id && sender.id !== chrome.runtime.id) return;

  if (msg.type === 'radio:ping') {
    try {
      sendResponse({ ok: true, pong: true });
    } catch (e) {
      /* ignore */
    }
    return;
  }

  if (msg.type === 'radio:offscreen-start') {
    enqueueControl(() => startCapture(msg.streamId, msg.config))
      .then(() => sendResponse({ ok: true }))
      .catch((err) => {
        const error = String((err && err.message) || err);
        try {
          sendResponse({ ok: false, error });
        } catch (e) {
          /* ignore */
        }
      });
    return true;
  }

  if (msg.type === 'radio:offscreen-stop') {
    enqueueControl(() => cleanupCapture(msg.reason || 'stop'))
      .then(() => sendResponse({ ok: true }))
      .catch(() => {
        try {
          sendResponse({ ok: true });
        } catch (e) {
          /* ignore */
        }
      });
    return true;
  }

  if (msg.type === 'radio:set-threshold') {
    const value = Number(msg.value);
    if (Number.isFinite(value)) thresholdDb = clampNumber(value, -90, -10, thresholdDb);
    try {
      sendResponse({ ok: true });
    } catch (e) {
      /* ignore */
    }
    return;
  }

  // 切段方式即时生效：'vad' = 电台模式（静音 1.2s 切段）；'fixed' = 视频模式（固定时长窗口）
  if (msg.type === 'radio:set-mode') {
    config.segmentMode = msg.value === 'fixed' ? 'fixed' : 'vad';
    syncRuntimeConfig();
    try {
      sendResponse({ ok: true });
    } catch (e) {
      /* ignore */
    }
    return;
  }

  if (msg.type === 'radio:set-fixed-ms') {
    const value = Number(msg.value);
    if (Number.isFinite(value)) {
      config.fixedSegmentMs = clampNumber(value, 3000, 60000, config.fixedSegmentMs);
      syncRuntimeConfig();
    }
    try {
      sendResponse({ ok: true });
    } catch (e) {
      /* ignore */
    }
    return;
  }

  // 插话纠错：用户在监听中向模型提问（纠正译名 / 确认漏听 / 问词义）。
  if (msg.type === 'radio:ask') {
    const question = String(msg.question || '').trim().slice(0, 500);
    if (!capturingActive) {
      try {
        sendResponse({ ok: false, error: '未在监听中，无法插话' });
      } catch (e) {
        /* ignore */
      }
      return;
    }
    if (interjectionBusy) {
      try {
        sendResponse({ ok: false, error: '上一条插话还在回答中，请稍候' });
      } catch (e) {
        /* ignore */
      }
      return;
    }
    if (!question) {
      try {
        sendResponse({ ok: false, error: '问题不能为空' });
      } catch (e) {
        /* ignore */
      }
      return;
    }
    interjectionBusy = true;
    try {
      sendResponse({ ok: true });
    } catch (e) {
      /* ignore */
    }
    const id = String(msg.id || '');
    const sessionId = msg.sessionId || '';
    runInterjection({ id, question, sessionId })
      .catch(() => {})
      .finally(() => releaseInterjection());
    return;
  }

  if (msg.type === 'radio:clear-subtitles') {
    clearSubtitles();
    try {
      sendResponse({ ok: true });
    } catch (e) {
      /* ignore */
    }
    return;
  }

  // 连接自检：由侧栏设置里的「测试连接」触发，不需要处于监听中。
  if (msg.type === 'radio:test-asr') {
    probeWhisper(msg.asrUrl || config.asrUrl)
      .then((r) => {
        try {
          sendResponse(r);
        } catch (e) {
          /* ignore */
        }
      })
      .catch((e) => {
        try {
          sendResponse({ ok: false, error: String((e && e.message) || e) });
        } catch (x) {
          /* ignore */
        }
      });
    return true;
  }

  if (msg.type === 'radio:test-deepseek') {
    const testCfg = { ...config, ...(msg.cfg && typeof msg.cfg === 'object' ? msg.cfg : {}) };
    probeDeepseek(testCfg)
      .then((r) => {
        try {
          sendResponse(r);
        } catch (e) {
          /* ignore */
        }
      })
      .catch((e) => {
        try {
          sendResponse({ ok: false, error: String((e && e.message) || e) });
        } catch (x) {
          /* ignore */
        }
      });
    return true;
  }
});

const ready = (async () => {
  await loadConfig();
  try {
    const { subtitles: saved } = await chrome.storage.session.get('subtitles');
    if (Array.isArray(saved)) {
      subtitles = saved.filter((x) => x && typeof x === 'object').slice(-MAX_SUBTITLES);
    }
  } catch (e) {
    /* ignore */
  }
})();

// 用存在性判断 + try/catch 包住：offscreen 里某些 API 若不可用，不应中断后面的顶层初始化。
try {
  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return;
      let touched = false;
      for (const [sk, ck] of Object.entries(STORAGE_KEYS)) {
        if (sk in changes) {
          config[ck] = changes[sk].newValue === undefined ? DEFAULT_CONFIG[ck] : changes[sk].newValue;
          touched = true;
        }
      }
      if (touched) syncRuntimeConfig();
    });
  }
} catch (e) {
  /* 忽略：启动时 loadConfig 仍会读取配置，侧栏也会随启动消息传入当前配置 */
}

// ---------------------------------------------------------------------------
// 字幕存储与广播
// ---------------------------------------------------------------------------

function persistSubtitles() {
  const snapshot = subtitles.slice(-MAX_SUBTITLES);
  persistChain = persistChain
    .then(() => chrome.storage.session.set({ subtitles: snapshot }))
    .catch(() => {});
}

function upsertSubtitle(item) {
  const idx = subtitles.findIndex((x) => x.id === item.id);
  if (idx >= 0) subtitles[idx] = { ...subtitles[idx], ...item };
  else subtitles.push({ ...item });
  if (subtitles.length > MAX_SUBTITLES) subtitles = subtitles.slice(-MAX_SUBTITLES);
  persistSubtitles();
  broadcast({ type: 'radio:subtitle', item });
}

function nextSubtitleId() {
  subtitleSeq += 1;
  return 'seg_' + Date.now().toString(36) + '_' + subtitleSeq.toString(36);
}

// ---------------------------------------------------------------------------
// 音频抓取与 VAD
// ---------------------------------------------------------------------------

function pickMimeType() {
  try {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported('audio/webm;codecs=opus')) {
      return 'audio/webm;codecs=opus';
    }
  } catch (e) {
    /* ignore */
  }
  return 'audio/webm';
}

function onRecorderData(event) {
  const chunk = event.data;
  if (!chunk || !chunk.size) return;
  // 第一片包含 EBML/WebM header；之后每个分片是独立的 cluster。
  // 每次打包都必须带上 headerChunk，否则 Whisper/ffmpeg 无法解码。
  if (!headerChunk) headerChunk = chunk;
  preBuffer.push(chunk);
  while (preBuffer.length > PREBUFFER_CHUNKS) preBuffer.shift();
  // 视频模式按固定窗口收集整段音频；电台模式只在说话期间收集。
  if (speaking || segmentMode === 'fixed') currentChunks.push(chunk);
}

function resetVadState() {
  headerChunk = null;
  preBuffer = [];
  currentChunks = [];
  speaking = false;
  aboveCount = 0;
  silentSince = 0;
  levelDb = -100;
  smoothDb = -100;
  vadBuf = null;
  segmentStartedAt = 0;
  segmentHasVoice = false;
  fixedOverlapChunks = [];
  prevTranscriptTail = '';
}

async function startCapture(streamId, configOverride) {
  await ready;
  await loadConfig();
  // 以侧栏启动时随消息带来的配置为准（即用户屏幕上看到的内容），覆盖 storage 读到的旧值。
  const override = pickRuntimeOverride(configOverride);
  if (Object.keys(override).length > 0) {
    config = { ...config, ...override };
    syncRuntimeConfig();
  }
  await cleanupCapture('restart');

  const mySession = ++sessionCounter;
  activeSession = mySession;
  history = [];
  resetVadState();

  let mediaStream;
  try {
    // 注意：constraints 必须使用 mandatory 的 chromeMediaSource 形式，Edge / Chrome 一致。
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId
        }
      },
      video: false
    });
  } catch (err) {
    throw new Error(
      '无法获取标签页音频：' +
        ((err && err.message) || String(err)) +
        '（streamId 可能已过期或被使用过，请重新点击「开始监听」）'
    );
  }

  // 若在 await 期间又有新的 start / stop，丢弃这次结果
  if (mySession !== activeSession) {
    try {
      mediaStream.getTracks().forEach((t) => t.stop());
    } catch (e) {
      /* ignore */
    }
    return;
  }

  try {
    // 先登记媒体流：即使后面创建 AudioContext / MediaRecorder 抛错，cleanupCapture 也能释放音轨。
    mediaStreamRef = mediaStream;

    // 使用默认采样率，不指定 16kHz：否则经 destination 回放时声音会变调/变速。
    // Whisper 服务端会自行解码 webm/opus，不需要在这里重采样。
    const audioContext = new AudioContext();
    audioContextRef = audioContext;
    if (audioContext.state === 'suspended') {
      await audioContext.resume().catch(() => {});
    }

    const source = audioContext.createMediaStreamSource(mediaStream);
    sourceRef = source;
    // tabCapture 捕获后，标签页原音频会被静音；接到 destination 才能让用户本地继续正常听到。
    source.connect(audioContext.destination);

    const analyser = audioContext.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0;
    analyserRef = analyser;
    source.connect(analyser);
    // 让 AnalyserNode 挂在一条通往 destination 的零增益支路上，保证它持续被渲染，但不会重复出声。
    const mute = audioContext.createGain();
    mute.gain.value = 0;
    analyser.connect(mute);
    mute.connect(audioContext.destination);

    const recorder = new MediaRecorder(mediaStream, {
      mimeType: pickMimeType(),
      audioBitsPerSecond: 32000
    });
    recorderRef = recorder;
    recorder.ondataavailable = onRecorderData;
    recorder.onerror = (event) => {
      const message = '音频录制出错：' + ((event && event.error && event.error.message) || '未知错误');
      failCapture(mySession, message);
    };
    recorder.start(CHUNK_MS);

    const track = mediaStream.getAudioTracks()[0];
    if (track) {
      track.addEventListener('ended', () => {
        if (activeSession === mySession && capturingActive) {
          failCapture(mySession, '标签页音频流已结束（标签页关闭、刷新或捕获被停止）。');
        }
      });
    }

    capturingActive = true;
    lastLevelBroadcast = 0;
    vadTimer = setInterval(() => vadTick(mySession), 100);
    broadcast({ type: 'radio:level', db: -100, speaking: false, thresholdDb, active: true });
  } catch (err) {
    if (mySession === activeSession) {
      await cleanupCapture('start-failed');
    }
    throw err instanceof Error ? err : new Error(String(err));
  }
}

function failCapture(session, message) {
  if (!capturingActive || session !== activeSession) return;
  capturingActive = false;
  broadcast({ type: 'radio:offscreen-state', status: 'error', error: message });
  cleanupCapture('error').catch(() => {});
}

function vadTick(session) {
  if (session !== activeSession) return;
  const analyser = analyserRef;
  if (!analyser) return;

  if (!vadBuf || vadBuf.length !== analyser.fftSize) {
    vadBuf = new Float32Array(analyser.fftSize);
  }
  analyser.getFloatTimeDomainData(vadBuf);
  let sum = 0;
  for (let i = 0; i < vadBuf.length; i++) {
    sum += vadBuf[i] * vadBuf[i];
  }
  const rms = Math.sqrt(sum / vadBuf.length);
  const db = rms > 0 ? 20 * Math.log10(rms) : -100;
  levelDb = Math.max(-100, Math.min(0, db));
  smoothDb = smoothDb <= -99 ? levelDb : smoothDb * 0.6 + levelDb * 0.4;
  smoothDb = Math.max(-100, Math.min(0, smoothDb));

  const now = performance.now();
  const above = smoothDb > thresholdDb;

  if (segmentMode === 'fixed') {
    // 视频模式：固定窗口切段，不依赖静音。
    // aboveCount 仍用于「段内是否有人声」判断（连续 2 次高于阈值才算有声音），
    // 纯静音的窗口直接丢弃，不送 Whisper。
    if (above) {
      aboveCount = Math.min(aboveCount + 1, 10);
      if (aboveCount >= 2) segmentHasVoice = true;
    } else {
      aboveCount = 0;
    }
    if (!segmentStartedAt) segmentStartedAt = now;
    if (now - segmentStartedAt >= fixedSegmentMs) {
      const hadVoice = segmentHasVoice;
      segmentStartedAt = now;
      segmentHasVoice = false;
      const windowChunks = currentChunks;
      if (hadVoice && windowChunks.length > 0) {
        // 上一窗口尾部作为本段开头的重叠音频（转写后要去重）；本窗口尾部留给下一段做重叠。
        const overlap = fixedOverlapChunks;
        fixedOverlapChunks = windowChunks.filter((c) => c && c !== headerChunk).slice(-FIXED_OVERLAP_CHUNKS);
        finishSegment({ fixed: true, overlap });
      } else {
        speaking = false;
        aboveCount = 0;
        silentSince = 0;
        currentChunks = [];
        fixedOverlapChunks = [];
      }
    }
  } else if (above) {
    aboveCount = Math.min(aboveCount + 1, 10);
    silentSince = 0;
    // 连续 2 个采样（约 200ms）高于阈值才认为说话开始，过滤单帧爆音；句首由 preBuffer 补偿。
    if (!speaking && aboveCount >= 2) {
      speaking = true;
      currentChunks = preBuffer.slice();
    }
  } else {
    aboveCount = 0;
    if (speaking) {
      if (!silentSince) {
        silentSince = now;
      } else if (now - silentSince >= silenceMs) {
        finishSegment();
      }
    }
  }

  if (now - lastLevelBroadcast >= 150) {
    lastLevelBroadcast = now;
    broadcast({
      type: 'radio:level',
      db: Math.round(smoothDb * 10) / 10,
      speaking,
      thresholdDb,
      active: true
    });
  }
}

function finishSegment(opts) {
  speaking = false;
  aboveCount = 0;
  silentSince = 0;

  const overlap = opts && Array.isArray(opts.overlap) ? opts.overlap : [];
  const parts = [];
  if (headerChunk) parts.push(headerChunk);
  let overlapBlocks = 0;
  for (const chunk of overlap) {
    if (chunk && chunk !== headerChunk) {
      parts.push(chunk);
      overlapBlocks += 1;
    }
  }
  for (const chunk of currentChunks) {
    if (chunk && chunk !== headerChunk) parts.push(chunk);
  }
  currentChunks = [];

  if (!parts.length) return;
  const blob = new Blob(parts, { type: 'audio/webm' });
  if (blob.size < 1000) return;
  if (opts && opts.fixed) {
    enqueueSegment(blob, { fixed: true, overlap: overlapBlocks > 0 });
  } else {
    enqueueSegment(blob);
  }
}

function enqueueSegment(blob, meta) {
  if (queue.length >= MAX_QUEUE) queue.shift();
  queue.push({
    blob,
    ts: Date.now(),
    fixed: !!(meta && meta.fixed),
    overlap: !!(meta && meta.overlap)
  });
  runQueue().catch(() => {});
}

async function runQueue() {
  if (processing) return;
  processing = true;
  const mySession = activeSession;
  try {
    while (queue.length > 0) {
      if (mySession !== activeSession) break;
      // 插话优先：用户正在等回答时，翻译先让路
      if (interjectionBusy) await waitForInterjection();
      if (mySession !== activeSession) break;
      const job = queue.shift();
      await processSegment(job, mySession);
      if (mySession !== activeSession) break;
    }
  } finally {
    if (mySession === activeSession) processing = false;
  }
}

// ---------------------------------------------------------------------------
// ASR 转写
// ---------------------------------------------------------------------------

// 视频模式：相邻两段之间有一段重叠音频，转写文本在衔接处会重复或错位。
// 1) 先试完全对齐：上一段结尾 k 个词 == 当前段开头 k 个词；
// 2) 不行再在上一段尾部窗口与当前段头部窗口里找最长公共连续词片段（忽略大小写与标点），
//    处理「下一段开头多出/改写了几个词」的错位情况（如 She slapped ... 对 my assistant slapped ...、
//    detectives and li- 对 detectives and London），删到该公共片段结束为止。
// 贴边（贴上一段结尾或贴当前段开头）的重合 ≥2 词才认；两端都不贴时必须 ≥5 词，避免误删常见短语。
// 若整段都是重复内容，返回 ''（调用方会把空文本当无效段跳过）。
// 无空格语言（中文 / 日文等）：按字符比对「上一段结尾 = 当前段开头」，重合 ≥4 个字才删。
function stripCharOverlap(previous, current) {
  const prevRaw = String(previous || '').trim();
  const curRaw = String(current || '').trim();
  if (!prevRaw || !curRaw) return curRaw;
  const normChar = (ch) => ch.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
  const prevChars = [];
  for (const ch of prevRaw) {
    const n = normChar(ch);
    if (n) prevChars.push(n);
  }
  const curChars = [];
  let pos = 0;
  for (const ch of curRaw) {
    const next = pos + ch.length;
    const n = normChar(ch);
    if (n) curChars.push({ n, end: next });
    pos = next;
  }
  const maxK = Math.min(MAX_OVERLAP_WORDS * 2, prevChars.length, curChars.length);
  for (let k = maxK; k >= 4; k -= 1) {
    let ok = true;
    for (let j = 0; j < k; j += 1) {
      if (prevChars[prevChars.length - k + j] !== curChars[j].n) {
        ok = false;
        break;
      }
    }
    if (ok) {
      const rest = curRaw.slice(curChars[k - 1].end);
      return rest.replace(/^[\s,.;:!?、。，；：！？]+/, '').trim();
    }
  }
  return curRaw;
}

function stripOverlap(previous, current) {
  const rawPrev = String(previous || '').trim();
  const rawCur = String(current || '').trim();
  const prevTokens = rawPrev.split(/\s+/).filter(Boolean);
  const curTokens = rawCur.split(/\s+/).filter(Boolean);
  if (!prevTokens.length || !curTokens.length) return rawCur;
  // 无空格语言（中文 / 日文等）或只有一个词时，走字符级重合处理
  if (prevTokens.length < 2 || curTokens.length < 2) return stripCharOverlap(rawPrev, rawCur);
  const norm = (w) => String(w).toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');
  const prevNorm = prevTokens.map(norm);
  const curNorm = curTokens.map(norm);

  // 1) 完全对齐
  const maxK = Math.min(MAX_OVERLAP_WORDS, prevTokens.length, curTokens.length);
  for (let k = maxK; k >= 2; k -= 1) {
    let ok = true;
    for (let i = 0; i < k; i += 1) {
      const a = prevNorm[prevTokens.length - k + i];
      const b = curNorm[i];
      if (!a || a !== b) {
        ok = false;
        break;
      }
    }
    if (ok) return curTokens.slice(k).join(' ').trim();
  }

  // 2) 错位对齐：最长公共连续词片段
  const tailStart = Math.max(0, prevTokens.length - MAX_OVERLAP_WORDS);
  const headLen = Math.min(curTokens.length, MAX_OVERLAP_WORDS + 8);
  let bestLen = 0;
  let bestPrevEnd = 0;
  let bestCurStart = 0;
  let bestCurEnd = 0;
  for (let pi = tailStart; pi < prevTokens.length; pi += 1) {
    if (!prevNorm[pi]) continue;
    for (let ci = 0; ci < headLen; ci += 1) {
      if (!curNorm[ci] || curNorm[ci] !== prevNorm[pi]) continue;
      let len = 1;
      while (
        pi + len < prevTokens.length &&
        ci + len < headLen &&
        prevNorm[pi + len] &&
        prevNorm[pi + len] === curNorm[ci + len]
      ) {
        len += 1;
      }
      if (len > bestLen) {
        bestLen = len;
        bestPrevEnd = pi + len;
        bestCurStart = ci;
        bestCurEnd = ci + len;
      }
    }
  }
  if (bestLen < 2) return rawCur;
  const atPrevEnd = bestPrevEnd >= prevTokens.length;
  const atCurStart = bestCurStart === 0;
  // 防误删：真实的重叠片段至少贴一端（≥2 词即可）；两端都不贴时必须 ≥5 词，
  // 否则 "thank you for" 这类恰好相同的常见短语会被当成重复删掉。
  if (!atPrevEnd && !atCurStart && bestLen < 5) return rawCur;
  return curTokens.slice(bestCurEnd).join(' ').trim();
}

// 视频窗口在词中间被截断时，Whisper 有时会吐出 "li-" 这样的残词。
// 只清掉结尾是「字母词 + 连字符/破折号」的尾巴；10-4、well-known 这类正常词不受影响。
function trimDanglingTail(text) {
  const cleaned = cleanTranscript(text);
  if (!/[-–—]$/.test(cleaned)) return cleaned;
  return cleaned.replace(/(^|\s)[A-Za-z][A-Za-z'’]*[-–—]+$/, '').trim();
}

function cleanTranscript(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function shouldIgnoreTranscript(text) {
  const cleaned = cleanTranscript(text);
  if (cleaned.length < 2) return true;
  // 任意文字的字母都可以（多语言模式）：只要不是纯标点 / 纯符号 / 纯数字（数字由下面的幻觉表处理）
  if (!/\p{L}/u.test(cleaned)) return true;
  // 整句只是 [MUSIC] / (applause) / ♪ ... ♪ 这类非语音标记；
  // 注意不能用“任意括号短句”一刀切，否则 (shots fired) 这种关键信息会被丢掉。
  const bracket = cleaned.match(/^[\[\(（【♪]+([^\]\)）】♪]*)[\]\)）】♪]+$/);
  if (bracket) {
    const inner = bracket[1].trim().toLowerCase();
    if (
      inner.length < 40 &&
      /^(music|applause|laughter|silence|crosstalk|inaudible|inaudible speech|unintelligible|no speech|noise|background noise|blank audio|static|siren|sirens|siren wailing|sound of siren)$/.test(
        inner
      )
    ) {
      return true;
    }
  }
  const normalized = cleaned
    .toLowerCase()
    .replace(/[.!?,;:"'()\[\]♪\-–—]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return true;
  if (HALLUCINATION_EXACT.has(normalized)) return true;
  return false;
}

async function transcribe(blob, cfg, signal, prompt) {
  const url = String(cfg.asrUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) {
    throw new Error('本地 Whisper 接口地址无效，请在设置中填写 http(s) 地址。');
  }
  const form = new FormData();
  form.append('file', blob, 'segment.webm');
  const modelName = String(cfg.asrModel || '').trim();
  if (modelName) form.append('model', modelName);
  const srcLang = normalizeSourceLang(cfg.sourceLang);
  if (srcLang !== 'auto') form.append('language', srcLang);
  form.append('response_format', 'json');
  form.append('temperature', '0');
  // 视频模式把上一段尾部文本当 prompt（OpenAI 兼容的可选字段），帮助 Whisper 衔接被切开的句子。
  const promptText = String(prompt || '').trim();
  if (promptText) form.append('prompt', promptText.slice(-600));

  let res;
  try {
    res = await fetch(url, { method: 'POST', body: form, signal });
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    throw new Error(
      '无法连接本地 Whisper 服务（' +
        url +
        '）：' +
        ((err && err.message) || String(err)) +
        '。请确认服务已启动，端口与地址正确。'
    );
  }
  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.text()).slice(0, 300);
    } catch (e) {
      /* ignore */
    }
    throw new Error('Whisper 接口返回 ' + res.status + (detail ? '：' + detail : ''));
  }
  let data;
  try {
    data = await res.json();
  } catch (e) {
    throw new Error('Whisper 接口返回的不是合法 JSON');
  }
  return cleanTranscript(String((data && (data.text ?? data.transcription ?? '')) || ''));
}

// ---------------------------------------------------------------------------
// DeepSeek 翻译与术语解读
// ---------------------------------------------------------------------------

// TERM_DATA 定义在文件顶部（避免 TDZ）；这里只放使用它的函数。

function formatTermsForPrompt() {
  const parts = [];
  if (TERM_DATA.disclaimer) parts.push('术语说明：' + TERM_DATA.disclaimer);
  const pushSection = (title, rows) => {
    if (!Array.isArray(rows) || !rows.length) return;
    parts.push(title + '：\n' + rows.map(([k, v]) => '- ' + k + ': ' + v).join('\n'));
  };
  pushSection('常见 10-codes', TERM_DATA.tenCodes);
  pushSection('响应等级（如 Code 1/2/3）', TERM_DATA.responseCodes);
  pushSection('其他常见缩写 / 术语', TERM_DATA.terms);
  return parts.join('\n\n');
}

function buildSystemPrompt(guidePrompt, sourceLang) {
  const lang = normalizeSourceLang(sourceLang);
  let lines;
  if (lang === 'en') {
    lines = [
      '你是一名美国警用无线电实时字幕的翻译与术语解读助手。输入是语音识别（ASR）得到的英文转写，可能来自警用无线电调度，也可能来自视频里的对话或旁白；可能带有噪声、口音、缩写和识别错误。',
      '请遵守：',
      '1. 结合提供的最近上下文纠正明显的识别错误与同音词（如 "ten four"→10-4、"code three"→Code 3、"BOLO"），但不得编造原文没有的信息；无法确定时按字面翻译。',
      '2. 把英文翻译成自然、简洁、适合作为实时字幕的中文，口语化、不逐词硬译，保留人名 / 呼号 / 车牌 / 门牌号等关键信息。数字代码保留原样并在必要处补充中文含义，例如 "10-20"、"Code 3"、"BOLO"。',
      '3. 对美国警用无线电术语做解读：10-codes、Code 1/2/3（以及 Code 4 等）、BOLO、APB、ATL、MVA、DUI、RP、RO 等常见缩写。它们的含义因州、县和部门而异，请结合上下文选择最可能的含义；如果不确定，在 notes 中简短注明“该代码因部门而异”之类的提示。',
      '4. 电影 / 视频里的口语、俚语、比喻要意译成自然的中文口语，不要生硬直译（例如把 Bunny-ear marketing 这类说法按语境翻顺）。',
      '5. 当前英文可能是被切开的半句：如果它明显接着上一句（与上下文里的英文局部重叠或紧接其后），请承接上文把中文说完整；与上文重复的英文部分不要重复翻译，只译新增部分。若整句大部分已在上文译过，translation 开头可加「…」表示接上句。',
      '6. 只输出一个 JSON 对象，不要输出 markdown 代码块或额外说明，格式严格为：{"translation":"中文翻译","notes":"术语注释"}。notes 只在句子包含警用代码、术语或不确定的识别时填写简短中文说明（不超过 60 字），否则为空字符串。'
    ];
  } else if (lang === 'auto') {
    lines = [
      '你是一名实时字幕翻译助手。输入是语音识别（ASR）得到的转写，源语言由 Whisper 自动检测，可能是英语，也可能是其他语言；内容可能来自警用无线电调度，也可能来自视频里的对话、旁白、讲座或播客，可能带有噪声、口音、缩写和识别错误。',
      '请遵守：',
      '1. 先判断源语言：如果是中文，就把口语整理为通顺自然的简体中文（不做外语翻译）；如果是其他语言，翻译成自然、简洁、适合作为实时字幕的中文，口语化、不逐词硬译，保留人名 / 地名 / 数字 / 专名等关键信息。',
      '2. 结合上下文纠正明显的识别错误与同音词，但不得编造原文没有的信息；无法确定时按字面翻译。',
      '3. 如果内容是美国警用无线电（出现 10-codes、Code 1/2/3、BOLO、Code 4 等），按通常含义理解，在 notes 中简短注明术语含义或“该代码因部门而异”；非警用内容不要硬套术语。',
      '4. 电影 / 视频里的口语、俚语、比喻要意译成自然的中文口语，不要生硬直译。',
      '5. 当前原文可能是被切开的半句：如果它明显接着上一句（与上下文里的原文局部重叠或紧接其后），请承接上文把中文说完整；与上文重复的原文部分不要重复翻译，只译新增部分。若整句大部分已在上文译过，translation 开头可加「…」表示接上句。',
      '6. 只输出一个 JSON 对象，不要输出 markdown 代码块或额外说明，格式严格为：{"translation":"中文翻译","notes":"术语注释"}。notes 只在句子包含警用代码、术语或不确定的识别时填写简短中文说明（不超过 60 字），否则为空字符串。'
    ];
  } else {
    const langName = sourceLangName(lang);
    lines = [
      '你是一名实时字幕翻译助手。输入是语音识别（ASR）得到的' + langName + '转写，可能来自视频里的对话、旁白、讲座或播客；可能带有噪声、口音、缩写和识别错误。',
      '请遵守：',
      '1. 把' + langName + '翻译成自然、简洁、适合作为实时字幕的中文，口语化、不逐词硬译，保留人名 / 地名 / 数字 / 专名等关键信息。',
      '2. 结合上下文纠正明显的识别错误，但不得编造原文没有的信息；无法确定时按字面翻译。',
      '3. 电影 / 视频里的口语、俚语、比喻要意译成自然的中文口语，不要生硬直译。',
      '4. 当前原文可能是被切开的半句：如果它明显接着上一句（与上下文里的原文局部重叠或紧接其后），请承接上文把中文说完整；与上文重复的原文部分不要重复翻译，只译新增部分。若整句大部分已在上文译过，translation 开头可加「…」表示接上句。',
      '5. 只输出一个 JSON 对象，不要输出 markdown 代码块或额外说明，格式严格为：{"translation":"中文翻译","notes":"术语注释"}。notes 只在句子包含专有名词、行业术语或不确定的识别时填写简短中文说明（不超过 60 字），否则为空字符串。'
    ];
  }
  const guide = String(guidePrompt || '').trim();
  if (guide) {
    lines.push('');
    lines.push('【本会话背景（用户提供，仅用于理解内容与选择翻译语气，不要翻译或复述它）】');
    lines.push(guide);
  }
  if (lang === 'en') {
    lines.push('');
    lines.push(formatTermsForPrompt());
  }
  return lines.join('\n');
}

function buildUserMessage(raw, histOrCtx, sourceLang) {
  const lang = normalizeSourceLang(sourceLang);
  const isEn = lang === 'en';
  const srcLabel = isEn ? 'EN' : '原文';
  const zhLabel = isEn ? 'ZH' : '译文';
  const lines = [];
  // 兼容旧调用：传数组 = 历史条目；传对象 = { summary, pairs, interjections }
  const ctx = Array.isArray(histOrCtx) ? { pairs: histOrCtx } : histOrCtx && typeof histOrCtx === 'object' ? histOrCtx : {};
  const summary = String(ctx.summary || '').trim();
  if (summary) {
    lines.push('【本会话较早内容的摘要（供参考，不要翻译）】');
    lines.push(summary);
    lines.push('');
  }
  const inter = Array.isArray(ctx.interjections) ? ctx.interjections : [];
  if (inter.length) {
    lines.push('【最近一次用户插话与你的回答（供参考，不要翻译）】');
    for (const h of inter) {
      if (h && h.question) lines.push('用户：' + h.question);
      if (h && h.answer) lines.push('你：' + h.answer);
    }
    lines.push('');
  }
  const pairs = Array.isArray(ctx.pairs) ? ctx.pairs : [];
  if (pairs.length) {
    lines.push('【最近的上下文（按时间顺序，仅供理解当前句子参考）】');
    pairs.forEach((h, i) => {
      if (!h) return;
      const en = h.rawEn !== undefined ? h.rawEn : h.raw !== undefined ? h.raw : '';
      const zh = h.zh !== undefined ? h.zh : h.translation !== undefined ? h.translation : '';
      lines.push(i + 1 + '. ' + srcLabel + ': ' + en);
      if (zh) lines.push('   ' + zhLabel + ': ' + zh);
    });
    lines.push('');
  }
  lines.push(
    isEn
      ? '【当前待翻译的英文转写】'
      : lang === 'auto'
        ? '【当前待翻译的转写（源语言由 Whisper 自动检测，请自动判断后再处理）】'
        : '【当前待翻译的' + sourceLangName(lang) + '转写】'
  );
  lines.push(raw);
  lines.push('');
  lines.push('请输出 JSON：{"translation":"...","notes":"..."}');
  return lines.join('\n');
}

function parseTranslation(text) {
  let t = String(text || '').trim();
  t = t
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const tryParse = (s) => {
    try {
      const o = JSON.parse(s);
      if (o && typeof o === 'object' && !Array.isArray(o)) return o;
    } catch (e) {
      /* ignore */
    }
    return null;
  };

  let obj = tryParse(t);
  if (!obj) {
    const start = t.indexOf('{');
    const end = t.lastIndexOf('}');
    if (start >= 0 && end > start) obj = tryParse(t.slice(start, end + 1));
  }

  if (obj) {
    const translation = String(obj.translation ?? obj.zh ?? obj.chinese ?? obj.translated ?? '').trim();
    const notesRaw = obj.notes ?? obj.note ?? obj.term_notes ?? '';
    let notes = '';
    if (Array.isArray(notesRaw)) notes = notesRaw.map((x) => String(x)).join('；');
    else if (notesRaw && typeof notesRaw === 'object') notes = JSON.stringify(notesRaw);
    else notes = String(notesRaw || '');
    notes = notes.trim();
    if (translation) return { translation, notes };
  }
  // 模型没按 JSON 返回时，降级为纯文本翻译，不让整条字幕丢失
  return { translation: t, notes: '' };
}

// 电台没有单独填写 Key 时，复用主侧栏设置里已配置的 DeepSeek Key（只读，不改写用户配置）。
async function resolveDeepseekKey(rawKey) {
  const own = String(rawKey || '').trim().replace(/^Bearer\s+/i, '');
  if (own) return own;
  try {
    const data = await chrome.storage.local.get('geekSidebarSettings');
    const s = data && data.geekSidebarSettings;
    if (!s || typeof s !== 'object') return '';
    if (s.providers && typeof s.providers === 'object') {
      const p = s.providers['deepseek-anthropic'];
      return String((p && p.apiKey) || '').trim();
    }
    // 旧版设置只有顶层 apiKey（当时只有 DeepSeek 一个提供者）
    return String(s.apiKey || '').trim();
  } catch (e) {
    return '';
  }
}

// DeepSeek chat 补全地址：电台翻译与插话共用。
// 电台翻译/插话都走 OpenAI 兼容的 chat/completions 协议。若用户把主侧栏设置里的
// Anthropic 协议 Base URL（…/anthropic 或 …/anthropic/v1/messages）抄了过来，
// 自动纠正到官方 chat 补全地址，避免 404/400。
function resolveChatEndpoint(cfg) {
  let url = String((cfg && cfg.deepseekUrl) || '').trim() || 'https://api.deepseek.com/chat/completions';
  if (/^https?:\/\/api\.deepseek\.com\/(anthropic(\/v1\/messages)?|v1\/messages)\/?$/i.test(url)) {
    url = 'https://api.deepseek.com/chat/completions';
  }
  return url;
}

// 从转写接口地址推导健康检查地址（.../v1/audio/transcriptions → .../health）。
function deriveHealthUrl(asrUrl) {
  try {
    const u = new URL(String(asrUrl || '').trim() || DEFAULT_CONFIG.asrUrl);
    const m = u.pathname.match(/^(.*)\/v1\/audio\/transcriptions\/?$/);
    u.pathname = (m ? m[1] : '') + '/health';
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch (e) {
    return '';
  }
}

// 连接测试：本地 Whisper 是否连通 + 服务端默认语言 / 已加载模型。
async function probeWhisper(asrUrl, timeoutMs = 4000) {
  const url = deriveHealthUrl(asrUrl);
  if (!url) return { ok: false, url: '', error: '转写接口地址不是合法的 URL' };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const res = await fetch(url, { method: 'GET', signal: ctrl.signal, cache: 'no-store' });
    const ms = Date.now() - t0;
    let data = null;
    try {
      data = await res.json();
    } catch (e) {
      data = null;
    }
    if (!res.ok) {
      const detail = data && (data.detail || data.error);
      return {
        ok: false,
        url,
        status: res.status,
        ms,
        error: 'HTTP ' + res.status + (detail ? '：' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 160) : '')
      };
    }
    if (!data || typeof data !== 'object') {
      return { ok: false, url, status: res.status, ms, error: '健康检查返回的不是 JSON（可能不是 Whisper 兼容服务）' };
    }
    const dl = typeof data.default_language === 'string' ? data.default_language.trim() : '';
    const dm = typeof data.default_model === 'string' ? data.default_model.trim() : '';
    const loaded = Array.isArray(data.loaded_models) ? data.loaded_models.map((x) => String(x)) : [];
    return {
      ok: true,
      url,
      status: res.status,
      ms,
      statusText: String(data.status || ''),
      defaultLanguage: dl,
      defaultModel: dm,
      loadedModels: loaded
    };
  } catch (err) {
    if (err && err.name === 'AbortError') return { ok: false, url, error: '请求超时（' + Math.round(timeoutMs / 1000) + ' 秒）' };
    return { ok: false, url, error: '连不上：' + ((err && err.message) || String(err)) };
  } finally {
    clearTimeout(timer);
  }
}

// 连接测试：向当前配置的 DeepSeek 端点发一条极短请求，回显「请求里的模型名」与「接口响应里的 model 字段」。
// 模型自己回答“我是谁”不可靠，所以这里显示的是请求体与响应字段，而不是让模型自报身份。
async function probeDeepseek(cfg, timeoutMs = 20000) {
  const c = cfg && typeof cfg === 'object' ? cfg : config;
  const url = resolveChatEndpoint(c);
  const model = String(c.deepseekModel || 'deepseek-chat').trim() || 'deepseek-chat';
  let key = '';
  try {
    key = await resolveDeepseekKey(c.deepseekKey);
  } catch (e) {
    key = '';
  }
  if (!key) {
    return { ok: false, url, model, error: '未配置 DeepSeek API Key（电台设置里没填，主侧栏设置里也没有可用的 DeepSeek Key）' };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const data = await postChat(
      url,
      {
        model,
        temperature: 0,
        max_tokens: 8,
        stream: false,
        messages: [{ role: 'user', content: 'ping' }]
      },
      key,
      ctrl.signal
    );
    const ms = Date.now() - t0;
    const returned = data && typeof data.model === 'string' ? data.model.trim() : '';
    const content = String((data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '');
    return { ok: true, url, model, returnedModel: returned, ms, content: content.slice(0, 60) };
  } catch (err) {
    if (err && err.name === 'AbortError') return { ok: false, url, model, error: '请求超时（' + Math.round(timeoutMs / 1000) + ' 秒）' };
    return { ok: false, url, model, error: String((err && err.message) || err) };
  } finally {
    clearTimeout(timer);
  }
}

async function translateText(raw, hist, cfg, signal) {
  const key = await resolveDeepseekKey(cfg.deepseekKey);
  if (!key) {
    throw new Error(
      '未配置 DeepSeek API Key（offscreen 读取到的 key 长度为 ' +
        String(cfg.deepseekKey || '').length +
        (lastConfigLoadError ? '，storage 读取失败：' + lastConfigLoadError : '') +
        '）：请在电台设置中填写，或在主设置里配置 DeepSeek 后自动复用。'
    );
  }
  const url = resolveChatEndpoint(cfg);
  const model = String(cfg.deepseekModel || 'deepseek-chat').trim() || 'deepseek-chat';
  const ctx = Array.isArray(hist) ? { pairs: hist } : hist && typeof hist === 'object' ? hist : {};
  const srcLang = normalizeSourceLang(cfg && cfg.sourceLang);
  const messages = [
    { role: 'system', content: buildSystemPrompt(ctx.guidePrompt, srcLang) },
    { role: 'user', content: buildUserMessage(raw, ctx, srcLang) }
  ];

  // 输出预算（含推理模型的思考 token）来自电台设置「最大输出 tokens」，默认 8000。
  // 普通对话模型输出很短、用不到上限；推理型模型思考较长时不会再被 600/2000 卡死。
  let maxTokens = clampMaxTokens(cfg && cfg.maxTokens);
  let data = await postChat(url, { model, temperature: 0.15, max_tokens: maxTokens, stream: false, messages }, key, signal);
  let choice = data && data.choices && data.choices[0];
  let msg = choice && choice.message;
  let content = String((msg && msg.content) || '').trim();

  // 推理型模型（带 reasoning_content）可能把额度花在思考上，content 为空。
  // 先尝试从 reasoning_content 里捞已经写好的 JSON 结果。
  if (!content && msg) {
    const salvaged = extractTranslationFromReasoning(msg.reasoning_content);
    if (salvaged) return salvaged;
  }
  if (!content) {
    // 仍为空：预算翻倍再试一次（不超过上限）；推理内容特别长时单次额度仍可能不够。
    const bigger = Math.min(maxTokens * 2, MAX_TOKENS_LIMIT);
    if (bigger > maxTokens) {
      maxTokens = bigger;
      data = await postChat(url, { model, temperature: 0.15, max_tokens: maxTokens, stream: false, messages }, key, signal);
      choice = data && data.choices && data.choices[0];
      msg = choice && choice.message;
      content = String((msg && msg.content) || '').trim();
      if (!content && msg) {
        const salvaged = extractTranslationFromReasoning(msg.reasoning_content);
        if (salvaged) return salvaged;
      }
    }
  }
  if (!content) {
    throw new Error(
      'DeepSeek 返回为空（finish_reason=' +
        ((choice && choice.finish_reason) || '未知') +
        '，推理内容长度=' +
        String((msg && msg.reasoning_content) || '').length +
        '，max_tokens=' +
        maxTokens +
        '）。可在电台设置里调大「最大输出 tokens」，或把模型改成 deepseek-chat 后重试。'
    );
  }
  return parseTranslation(content);
}

// 主动中止（插话打断 / 停止监听）时，浏览器在读取响应体阶段抛出的错误不一定是
// AbortError（可能是 TypeError: Failed to fetch 等）。只要 signal 已经 aborted，
// 一律按 AbortError 处理，避免被上层误判成「响应不是合法 JSON」。
function throwIfAborted(signal, err) {
  if (err && err.name === 'AbortError') throw err;
  if (signal && signal.aborted) {
    const e = new Error('aborted');
    e.name = 'AbortError';
    e.reason = signal.reason;
    throw e;
  }
}

// 两次尝试之间等一小会儿；期间收到中止信号就立刻抛 AbortError，不再重试。
function retryDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    const aborted = () => {
      const e = new Error('aborted');
      e.name = 'AbortError';
      return e;
    };
    if (signal && signal.aborted) {
      reject(aborted());
      return;
    }
    const t = setTimeout(() => {
      if (signal && signal.aborted) reject(aborted());
      else resolve();
    }, ms);
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(t);
          reject(aborted());
        },
        { once: true }
      );
    }
  });
}

// 向 DeepSeek chat/completions 发请求并返回解析后的 JSON；统一错误文案。
// 偶发瞬时故障（连不上、5xx/429、200 但响应体不是合法 JSON / 读取响应中断）自动重试一次；
// 4xx 与主动中止（插话打断/停止监听）不重试。
async function postChat(url, body, key, signal) {
  const maxAttempts = 2;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let res = null;
    try {
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + key
          },
          body: JSON.stringify(body),
          signal
        });
      } catch (err) {
        throwIfAborted(signal, err);
        const e = new Error('无法连接 DeepSeek 接口：' + ((err && err.message) || String(err)));
        e.retryable = true;
        throw e;
      }

      if (!res.ok) {
        let detail = '';
        try {
          const txt = await res.text();
          try {
            const j = JSON.parse(txt);
            detail = (j && j.error && (j.error.message || j.error)) || txt;
          } catch (e) {
            detail = txt;
          }
        } catch (e) {
          throwIfAborted(signal, e);
          /* ignore */
        }
        const e = new Error('DeepSeek 接口返回 ' + res.status + (detail ? '：' + String(detail).slice(0, 300) : ''));
        e.retryable = res.status >= 500 || res.status === 429;
        throw e;
      }

      // 先留一份克隆用于在解析失败时取样响应内容（不影响正常路径的 res.json()）。
      const clone = typeof res.clone === 'function' ? res.clone() : null;
      try {
        return await res.json();
      } catch (e) {
        throwIfAborted(signal, e);
        const ct =
          res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-type') || '未知' : '未知';
        let snippet = '';
        try {
          if (clone && typeof clone.text === 'function') snippet = String(await clone.text());
          else if (typeof res.text === 'function') snippet = String(await res.text());
        } catch (e2) {
          throwIfAborted(signal, e2);
          /* 拿不到响应内容也没关系，至少保留状态码与 Content-Type */
        }
        snippet = snippet.replace(/\s+/g, ' ').trim().slice(0, 140);
        let err;
        if (e && e.name === 'SyntaxError') {
          err = new Error(
            'DeepSeek 接口返回的不是合法 JSON（HTTP ' +
              res.status +
              '，Content-Type: ' +
              ct +
              (snippet ? '，响应开头：' + snippet : '') +
              '）'
          );
        } else {
          err = new Error('读取 DeepSeek 响应失败：' + ((e && e.message) || String(e)) + '（HTTP ' + res.status + '）');
        }
        err.retryable = true;
        throw err;
      }
    } catch (err) {
      lastErr = err;
      if (signal && signal.aborted) {
        const ae = new Error('aborted');
        ae.name = 'AbortError';
        ae.reason = signal.reason;
        throw ae;
      }
      if (!err || !err.retryable || attempt >= maxAttempts) throw err;
      await retryDelay(600, signal);
    }
  }
  throw lastErr || new Error('DeepSeek 请求失败');
}

// 从推理型模型（如带 thinking 的 flash 模型）的 reasoning_content 里提取 {"translation":...,"notes":...}。
function extractTranslationFromReasoning(reasoning) {
  const s = String(reasoning || '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try {
      const o = JSON.parse(s.slice(a, b + 1));
      if (o && typeof o.translation === 'string' && o.translation.trim()) {
        return { translation: o.translation.trim(), notes: String(o.notes || '').trim() };
      }
    } catch (e) {
      /* ignore */
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 单段处理：ASR → 立即显示英文（翻译中）→ DeepSeek → 更新字幕
// ---------------------------------------------------------------------------

function makeController() {
  const c = new AbortController();
  currentController = c;
  return c;
}

function releaseController(c) {
  if (currentController === c) currentController = null;
}

async function processSegment(job, session) {
  if (session !== activeSession) return;
  const cfg = { ...config };

  let raw = '';
  let item = null;

  if (job && job.resume && job.resume.item) {
    // 插话抢占后重试：ASR 与字幕条目都已就绪，只重新翻译，不重复转写。
    raw = String(job.resume.raw || '');
    item = { ...job.resume.item };
  } else {
    // 视频模式：把上一段的尾部文本作为 Whisper 的 prompt 帮助衔接（重叠音频也已在本段开头）；
    // 电台模式不带 prompt，也不做文本去重。
    const isFixed = !!job.fixed;
    const whisperPrompt = isFixed && job.overlap ? String(prevTranscriptTail || '').slice(-600) : '';

    // 第一步：本地 Whisper
    const c1 = makeController();
    try {
      raw = await transcribe(job.blob, cfg, c1.signal, whisperPrompt);
    } catch (err) {
      if (session !== activeSession || (err && err.name === 'AbortError')) return;
      if (isFixed) prevTranscriptTail = '';
      broadcast({ type: 'radio:notice', level: 'error', text: '转写失败：' + String((err && err.message) || err) });
      return;
    } finally {
      releaseController(c1);
    }
    if (session !== activeSession) return;
    raw = cleanTranscript(raw);
    if (isFixed) {
      const previous = prevTranscriptTail;
      // 先更新：下一段拿本段原始转写（去掉结尾残词）做去重 / 当 prompt。
      const rawForTail = raw && !shouldIgnoreTranscript(raw) ? trimDanglingTail(raw) : '';
      prevTranscriptTail = rawForTail;
      if (job.overlap && previous && rawForTail) {
        raw = cleanTranscript(stripOverlap(previous, raw));
      }
      // 本段处于窗口边界，结尾可能同样留下半截词。
      raw = trimDanglingTail(raw);
    } else {
      prevTranscriptTail = '';
    }
    if (!raw || shouldIgnoreTranscript(raw)) return;

    // 当前会话 id：有会话时，提示词 / 摘要 / 最近上下文 / 插话都从会话库里取。
    const activeSid = await readActiveSessionId();
    item = {
      id: nextSubtitleId(),
      ts: job.ts || Date.now(),
      raw,
      translated: '',
      notes: '',
      status: 'pending',
      error: '',
      sessionId: activeSid,
      mode: isFixed ? 'video' : 'radio'
    };
    upsertSubtitle({ ...item });
  }

  // 用户正在插话（或刚打断重建队列）：等插话回答完成再继续翻译，避免两条回复抢路。
  if (interjectionBusy) await waitForInterjection();
  if (session !== activeSession) return;

  // 第二步：DeepSeek（会话提示词 + 滚动摘要 + 最近 historyCount 条已完成翻译）
  let ctx = null;
  const sidForCtx = item.sessionId || (await readActiveSessionId());
  if (sidForCtx) {
    try {
      const rs = typeof globalThis !== 'undefined' ? globalThis.RadioSessions : null;
      if (rs && typeof rs.getContext === 'function') {
        ctx = await rs.getContext(sidForCtx, { maxPairs: historyCount });
      }
    } catch (e) {
      ctx = null;
    }
  }
  if (ctx && summaryMode === 'off') ctx.summary = '';
  const histOrCtx = ctx || (historyCount > 0 ? history.slice(-historyCount) : []);
  if (session !== activeSession) return;
  const c2 = makeController();
  translationController = c2;
  let result;
  try {
    // 翻译时重读最新配置：ASR 转写期间用户在设置里刚填好的 Key / URL 也能赶上这一句。
    result = await translateText(raw, histOrCtx, { ...config }, c2.signal);
  } catch (err) {
    if (session !== activeSession) return;
    if ((err && err.name === 'AbortError') || (c2.signal && c2.signal.aborted)) {
      if (c2.signal && c2.signal.reason === 'interjection') {
        // 插话抢占了这次翻译：放回队首，等插话回答完再翻（不显示失败）。
        queue.unshift({ ...job, resume: { item, raw } });
      }
      return;
    }
    item.status = 'error';
    item.error = '翻译失败：' + String((err && err.message) || err);
    upsertSubtitle({ ...item });
    history.push({ raw, translation: '' });
    if (history.length > 12) history.shift();
    return;
  } finally {
    if (translationController === c2) translationController = null;
    releaseController(c2);
  }
  if (session !== activeSession) return;

  item.status = 'done';
  item.translated = result.translation;
  item.notes = result.notes || '';
  item.error = '';
  upsertSubtitle({ ...item });
  history.push({ raw, translation: result.translation });
  if (history.length > 12) history.shift();
  broadcast({ type: 'radio:notice', level: 'clear', text: '' });
}

// ---------------------------------------------------------------------------
// 插话纠错（监听中向模型提问：纠正译名 / 确认漏听 / 问词义）
// ---------------------------------------------------------------------------

function waitForInterjection() {
  if (!interjectionBusy) return Promise.resolve();
  return new Promise((resolve) => {
    interjectionWaiters.push(resolve);
  });
}

function releaseInterjection() {
  interjectionBusy = false;
  askController = null;
  const waiters = interjectionWaiters;
  interjectionWaiters = [];
  for (const r of waiters) {
    try {
      r();
    } catch (e) {
      /* ignore */
    }
  }
}

function buildInterjectionMessages(question, ctx, guidePrompt, sourceLang) {
  const lang = normalizeSourceLang(sourceLang);
  const langLabel = lang === 'en' ? '英文' : lang === 'auto' ? '多语言（自动检测）' : sourceLangName(lang);
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  const summary = String(c.summary || '').trim();
  const pairs = Array.isArray(c.pairs) ? c.pairs : [];
  const inter = Array.isArray(c.interjections) ? c.interjections : [];
  const lines = [
    '你是实时听译助手，用户正在监听一段' + langLabel + '音频（可能是电台调度、讲座或视频），后台一直在持续转写与翻译。',
    '现在用户在监听过程中插话提问，通常是纠正某个专有名词的译法、确认一句漏听的话，或问一个词在当前语境里的意思。',
    '请结合上下文简短准确地回答，优先直接给出答案；涉及外文原文时顺带给出修正后的中文译法。只输出回答正文，不要寒暄，不要复述问题。',
    '',
    '【本会话背景】',
    String(guidePrompt || '').trim() || '（无）'
  ];
  if (summary) {
    lines.push('', '【会话摘要】', summary);
  }
  if (pairs.length) {
    lines.push('', '【最近的双语上下文（按时间顺序，仅供理解，不要逐条翻译）】');
    pairs.forEach((h, i) => {
      if (!h) return;
      const en = h.rawEn !== undefined ? h.rawEn : h.raw !== undefined ? h.raw : '';
      const zh = h.zh !== undefined ? h.zh : h.translation !== undefined ? h.translation : '';
      lines.push(i + 1 + '. EN: ' + en);
      if (zh) lines.push('   ZH: ' + zh);
    });
  }
  if (inter.length) {
    lines.push('', '【更早的插话问答（供参考）】');
    for (const h of inter) {
      if (h && h.question) lines.push('用户：' + h.question);
      if (h && h.answer) lines.push('你：' + h.answer);
    }
  }
  const system = lines.join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: String(question || '') }
  ];
}

// 插话请求：抢占正在进行的翻译（不打断 ASR），带会话提示词 / 摘要 / 最近双语 / 上次插话问答直接问 DeepSeek，
// 回答用 radio:interjection 广播给侧栏（由侧栏负责重试、落库与显示）。
async function runInterjection(msg) {
  const id = String((msg && msg.id) || 'ask-' + Date.now());
  const question = String((msg && msg.question) || '').trim().slice(0, 500);
  const ts = Date.now();
  let sid = String((msg && msg.sessionId) || '');
  let answer = '';
  let error = '';
  try {
    if (!question) throw new Error('问题不能为空');
    const cfg = { ...config };
    // 抢占：只打断正在进行的翻译请求；转写很快，让它自然结束。
    if (translationController) {
      try {
        translationController.abort('interjection');
      } catch (e) {
        /* ignore */
      }
    }
    const key = await resolveDeepseekKey(cfg.deepseekKey);
    if (!key) {
      throw new Error('未配置 DeepSeek API Key：请在电台设置中填写，或在主设置里配置 DeepSeek 后自动复用。');
    }
    if (!sid) sid = await readActiveSessionId();
    let ctx = null;
    if (sid) {
      try {
        const rs = typeof globalThis !== 'undefined' ? globalThis.RadioSessions : null;
        if (rs && typeof rs.getContext === 'function') {
          ctx = await rs.getContext(sid, { maxPairs: historyCount });
        }
      } catch (e) {
        ctx = null;
      }
    }
    if (!ctx) ctx = {};
    if (summaryMode === 'off') ctx.summary = '';
    const messages = buildInterjectionMessages(question, ctx, ctx.guidePrompt, normalizeSourceLang(cfg.sourceLang));
    const url = resolveChatEndpoint(cfg);
    const model = String(cfg.deepseekModel || 'deepseek-chat').trim() || 'deepseek-chat';
    const c = new AbortController();
    askController = c;
    let maxTokens = 500;
    let data = await postChat(url, { model, temperature: 0.2, max_tokens: maxTokens, stream: false, messages }, key, c.signal);
    let m = data && data.choices && data.choices[0] && data.choices[0].message;
    answer = String((m && m.content) || '').trim();
    if (!answer) {
      // 推理模型可能把 500 tokens 花在 reasoning_content 上、content 为空：加额度再试一次。
      maxTokens = 1500;
      data = await postChat(url, { model, temperature: 0.2, max_tokens: maxTokens, stream: false, messages }, key, c.signal);
      m = data && data.choices && data.choices[0] && data.choices[0].message;
      answer = String((m && m.content) || '').trim();
    }
    if (!answer) throw new Error('DeepSeek 返回为空，请稍后重试或换用 deepseek-chat 模型');
  } catch (err) {
    if (err && err.name === 'AbortError') error = '插话已取消（监听已停止）';
    else error = String((err && err.message) || err);
  }
  if (error) {
    broadcast({ type: 'radio:interjection', id, sessionId: sid, question, status: 'error', error, ts });
  } else {
    broadcast({ type: 'radio:interjection', id, sessionId: sid, question, status: 'done', answer, ts });
  }
}

// ---------------------------------------------------------------------------
// 清理
// ---------------------------------------------------------------------------

async function cleanupCapture(reason) {
  activeSession = ++sessionCounter; // 使旧会话里的异步回调全部失效
  capturingActive = false;

  if (vadTimer) {
    clearInterval(vadTimer);
    vadTimer = null;
  }

  if (recorderRef) {
    const rec = recorderRef;
    recorderRef = null;
    try {
      rec.ondataavailable = null;
      rec.onerror = null;
      if (rec.state !== 'inactive') rec.stop();
    } catch (e) {
      /* ignore */
    }
  }

  queue = [];
  if (currentController) {
    try {
      currentController.abort();
    } catch (e) {
      /* ignore */
    }
    currentController = null;
  }
  processing = false;
  translationController = null;
  if (askController) {
    try {
      askController.abort();
    } catch (e) {
      /* ignore */
    }
  }
  releaseInterjection();

  if (mediaStreamRef) {
    try {
      mediaStreamRef.getTracks().forEach((t) => t.stop());
    } catch (e) {
      /* ignore */
    }
    mediaStreamRef = null;
  }

  sourceRef = null;
  analyserRef = null;
  if (audioContextRef) {
    const ctx = audioContextRef;
    audioContextRef = null;
    try {
      await ctx.close();
    } catch (e) {
      /* ignore */
    }
  }

  resetVadState();
  broadcast({ type: 'radio:level', db: -100, speaking: false, thresholdDb, active: false });
}

function clearSubtitles() {
  subtitles = [];
  persistSubtitles();
  broadcast({ type: 'radio:subtitles-cleared' });
}
