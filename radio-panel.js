// radio-panel.js — 主侧栏里的电台面板：启停、设置持久化、实时双语字幕渲染
// 集成说明：面板挂载在 sidepanel.html 的 #radioHost 的 Shadow DOM 里，样式/ID 与主侧栏完全隔离。
(function () {
  'use strict';

const DEFAULT_ASR_URL = 'http://127.0.0.1:8010/v1/audio/transcriptions';
// 旧默认地址（8000）与 civ_mcp 的监听重叠，初始化读到它时自动迁到 8010 并写回。
const LEGACY_DEFAULT_ASR_URL = 'http://127.0.0.1:8000/v1/audio/transcriptions';

const DEFAULTS = {
  asrUrl: DEFAULT_ASR_URL,
  asrModel: 'small',
  sourceLang: 'en',
  deepseekUrl: 'https://api.deepseek.com/chat/completions',
  deepseekKey: '',
  deepseekModel: 'deepseek-chat',
  maxTokens: 8000,
  thresholdDb: -40,
  silenceMs: 1200,
  historyCount: 6,
  summaryMode: 'auto',
  segmentMode: 'vad',
  fixedSegmentMs: 10000
};

const MAX_ITEMS = 120;
const METER_MIN = -70;
const METER_MAX = -10;

// 挂载后 root 指向 ShadowRoot；未挂载时回退到 document（light DOM 里存放的模板）。
let root = null;
const $ = (id) => (root && root.getElementById(id)) || document.getElementById(id);

// 持久化到 chrome.storage.local 时使用带 radio 前缀的键，避免与主侧栏设置的键冲突。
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

// 源语言选项（与 offscreen 中的 SOURCE_LANGUAGES / 设置里的下拉框一致）
const SOURCE_LANG_CODES = [
  'auto',
  'en',
  'zh',
  'ja',
  'ko',
  'fr',
  'de',
  'es',
  'pt',
  'it',
  'ru',
  'ar',
  'hi',
  'th',
  'vi',
  'id',
  'tr',
  'nl',
  'pl'
];

// 给「测试连接」结果展示用的语言中文名（与设置下拉的选项文案一致）。
const SOURCE_LANG_LABELS = {
  auto: '自动检测',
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
  pl: '波兰语'
};

function sourceLangLabel(code) {
  const c = normalizeSourceLang(code);
  return (SOURCE_LANG_LABELS[c] || c) + '（' + c + '）';
}
function normalizeSourceLang(v) {
  const s = String(v === undefined || v === null ? '' : v).trim().toLowerCase();
  return SOURCE_LANG_CODES.includes(s) ? s : 'en';
}

function pickConfigFromStorage(data) {
  const out = { ...DEFAULTS };
  if (data && typeof data === 'object') {
    for (const [sk, ck] of Object.entries(STORAGE_KEYS)) {
      if (data[sk] !== undefined) out[ck] = data[sk];
    }
  }
  if (String(out.asrUrl || '').trim() === LEGACY_DEFAULT_ASR_URL) out.asrUrl = DEFAULTS.asrUrl;
  out.sourceLang = normalizeSourceLang(out.sourceLang);
  return out;
}

function storagePatchFromConfig() {
  const patch = {};
  for (const [sk, ck] of Object.entries(STORAGE_KEYS)) patch[sk] = cfg[ck];
  return patch;
}

let cfg = { ...DEFAULTS };
let state = { status: 'idle', tabId: null, tabTitle: null, error: null, startedAt: null };
let items = [];
const itemEls = new Map();
let autoScroll = true;
let unread = 0;
let stickRaf = 0;
let lastAutoScrollTop = -1;
let lastAutoScrollAt = 0;
let startingLocal = false;
let noticeTimer = null;
let savedTimer = null;
let thresholdSaveTimer = null;
let targetTabLabel = '';
// 会话（IndexedDB）
let activeSessionId = null;
let sessionList = [];
let promptSaveTimer = null;
let summarizingSessionId = null;
let pendingForceSummary = null;
const SUMMARY_EVERY = 20;
// 插话纠错（监听中向模型提问）
let askItems = []; // 当前会话的插话问答 [{ id, q, a, status: 'pending'|'done'|'error', error }]
let askPending = null; // 正在等回答的那条插话
// 插话区滚动跟随：默认贴底显示最新问答；用户用滚轮/触摸/拖动接管后以用户为准，
// 滚回最底部或切换会话后恢复自动跟随。
let askStick = true;
let askStickRaf = 0;
let askAutoScrollTop = -1;
let askAutoScrollAt = 0;

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

function clamp(n, lo, hi) {
  n = Number(n);
  if (!Number.isFinite(n)) return lo;
  return Math.min(hi, Math.max(lo, n));
}

function formatTime(ts) {
  const d = new Date(ts || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

// 单向消息：读取 lastError，避免“无人接收”在控制台刷错误
function fireAndForget(msg) {
  try {
    chrome.runtime.sendMessage(msg, () => {
      void chrome.runtime.lastError;
    });
  } catch (e) {
    /* ignore */
  }
}

// 需要接收方回执的消息（带超时兜底）
function sendBg(msg) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        if (chrome.runtime.lastError) {
          finish(undefined);
          return;
        }
        finish(res);
      });
    } catch (e) {
      finish(undefined);
    }
    setTimeout(() => finish(undefined), 1500);
  });
}

// 发插话给 offscreen（接收方即刻回执 {ok} 或 {ok:false,error}，回答稍后通过 radio:interjection 广播）
function sendAsk(msg) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        if (chrome.runtime.lastError) {
          finish({ ok: false, error: '插话通道未响应：' + chrome.runtime.lastError.message });
          return;
        }
        finish(res || { ok: false, error: '插话通道未响应' });
      });
    } catch (e) {
      finish({ ok: false, error: String((e && e.message) || e) });
    }
    setTimeout(() => finish({ ok: false, error: '插话发送超时' }), 3000);
  });
}

// 连接测试用的请求/响应封装：超时按调用方给的时长决定（DeepSeek 一次最小请求可能要好几秒）。
function sendTest(msg, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        if (chrome.runtime.lastError) {
          finish({ ok: false, error: '测试通道未响应：' + chrome.runtime.lastError.message });
          return;
        }
        finish(res || { ok: false, error: '测试通道未响应' });
      });
    } catch (e) {
      finish({ ok: false, error: String((e && e.message) || e) });
    }
    setTimeout(() => finish({ ok: false, error: '测试超时（' + Math.round(timeoutMs / 1000) + ' 秒内无响应）' }), timeoutMs);
  });
}

let connTesting = false;

// 把两次探测的结果画进设置抽屉里的 #testResult。全部用 textContent，避免任何注入。
function renderConnResults(asr, ds) {
  const box = $('testResult');
  if (!box) return;
  box.textContent = '';
  box.hidden = false;

  const addRow = (title, ok, lines) => {
    const row = document.createElement('div');
    row.className = 'conn-row ' + (ok ? 'ok' : 'fail');
    const head = document.createElement('div');
    head.className = 'conn-head';
    const badge = document.createElement('span');
    badge.className = 'conn-badge';
    badge.textContent = ok ? '✓' : '✗';
    const name = document.createElement('b');
    name.textContent = title;
    head.appendChild(badge);
    head.appendChild(name);
    row.appendChild(head);
    for (const text of lines) {
      const line = document.createElement('div');
      line.className = 'conn-line';
      line.textContent = text;
      row.appendChild(line);
    }
    box.appendChild(row);
  };

  // ---- Whisper ----
  {
    const lines = [];
    if (asr && asr.ok) {
      lines.push('已连通' + (asr.status ? '（HTTP ' + asr.status + (asr.ms !== undefined ? '，' + asr.ms + ' ms' : '') + '）' : ''));
      const dl = String(asr.defaultLanguage || '');
      lines.push('服务端默认语言：' + (dl ? dl + (dl === 'auto' ? '（自动检测）' : '') : '未报告（服务端可能是旧版）'));
      const loaded = Array.isArray(asr.loadedModels) && asr.loadedModels.length ? asr.loadedModels.join('、') : (asr.defaultModel || '未知');
      lines.push('已加载模型：' + loaded);
    } else {
      lines.push('未连通：' + ((asr && asr.error) || '未知错误'));
      if (asr && asr.url) lines.push('检查地址：' + asr.url);
    }
    const cur = normalizeSourceLang(cfg.sourceLang);
    lines.push('扩展当前源语言：' + sourceLangLabel(cur));
    lines.push(cur === 'auto' ? '请求方式：不发送 language 字段，由 Whisper 自动检测' : '请求方式：发送 language=' + cur);
    addRow('本地 Whisper', !!(asr && asr.ok), lines);
  }

  // ---- DeepSeek ----
  {
    const lines = [];
    if (ds && ds.ok) {
      lines.push('已连通' + (ds.ms !== undefined ? '（' + ds.ms + ' ms）' : ''));
      lines.push('请求模型：' + (ds.model || '（未知）') + ' · 响应模型：' + (ds.returnedModel || '响应未带 model 字段'));
    } else {
      lines.push('未连通：' + ((ds && ds.error) || '未知错误'));
      if (ds && ds.model) {
        lines.push('请求模型：' + ds.model + (ds.returnedModel ? ' · 响应模型：' + ds.returnedModel : ''));
      }
    }
    if (ds && ds.url) lines.push('接口地址：' + ds.url);
    addRow('DeepSeek 翻译', !!(ds && ds.ok), lines);
  }
}

async function runConnectionTests() {
  if (connTesting) return;
  connTesting = true;
  const btn = $('testConnBtn');
  const box = $('testResult');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '测试中…';
  }
  if (box) {
    box.hidden = false;
    box.textContent = '正在测试本地 Whisper 与 DeepSeek 连接…';
  }
  try {
    // 未监听时 offscreen 不存在；先让 background 创建它（不改变监听状态），再并发探测两个接口。
    const ensured = await sendTest({ type: 'radio:ensure-offscreen' }, 8000);
    if (!ensured || !ensured.ok) {
      const err = '无法创建/连接离屏文档：' + ((ensured && ensured.error) || '未返回结果');
      renderConnResults({ ok: false, error: err }, { ok: false, error: err });
      return;
    }
    const [asr, ds] = await Promise.all([
      sendTest({ type: 'radio:test-asr', asrUrl: cfg.asrUrl }, 9000),
      sendTest(
        {
          type: 'radio:test-deepseek',
          cfg: { deepseekUrl: cfg.deepseekUrl, deepseekKey: cfg.deepseekKey, deepseekModel: cfg.deepseekModel }
        },
        25000
      )
    ]);
    renderConnResults(asr, ds);
  } catch (e) {
    const err = String((e && e.message) || e);
    renderConnResults({ ok: false, error: err }, { ok: false, error: err });
  } finally {
    connTesting = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = '测试连接（Whisper + DeepSeek）';
    }
  }
}

function showNotice(level, text) {
  const n = $('notice');
  clearTimeout(noticeTimer);
  if (!text) {
    n.textContent = '';
    n.className = 'notice';
    n.dataset.level = '';
    return;
  }
  n.textContent = text;
  n.className = 'notice ' + (level || 'info');
  n.dataset.level = level || 'info';
  if (level !== 'error') {
    noticeTimer = setTimeout(() => showNotice('info', ''), 6000);
  }
}

function flashSaved() {
  const hint = $('savedHint');
  hint.textContent = '已保存';
  hint.classList.add('flash');
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => {
    hint.textContent = '修改后自动保存';
    hint.classList.remove('flash');
  }, 1600);
}

// ---------------------------------------------------------------------------
// 设置
// ---------------------------------------------------------------------------

function pctOfMeter(db) {
  return Math.max(0, Math.min(100, ((db - METER_MIN) / (METER_MAX - METER_MIN)) * 100));
}

function refreshThresholdUi() {
  const th = clamp(cfg.thresholdDb, -90, -10);
  $('thresholdValue').textContent = Math.round(th) + ' dB';
  $('meterThreshold').style.left = pctOfMeter(th) + '%';
  const sec = Number(cfg.silenceMs) / 1000;
  $('silenceHint').textContent = Number.isFinite(sec)
    ? (Math.round(sec * 10) / 10).toString()
    : '1.2';
}

// 切段模式 UI：电台模式（静音触发） / 视频模式（固定时长窗口）
function refreshModeUi() {
  const mode = cfg.segmentMode === 'fixed' ? 'fixed' : 'vad';
  const vadBtn = $('radioModeVad');
  const fixedBtn = $('radioModeFixed');
  vadBtn.classList.toggle('active', mode !== 'fixed');
  fixedBtn.classList.toggle('active', mode === 'fixed');
  vadBtn.setAttribute('aria-pressed', String(mode !== 'fixed'));
  fixedBtn.setAttribute('aria-pressed', String(mode === 'fixed'));
  $('fixedSegmentRow').hidden = mode !== 'fixed';
  $('radioVadHint').hidden = mode === 'fixed';
  $('radioFixedHint').hidden = mode !== 'fixed';
  const sec = Math.round(clamp(cfg.fixedSegmentMs, 3000, 60000) / 1000);
  $('radioFixedSec').value = String(sec);
  $('fixedHintSec').textContent = String(sec);
}

function setSegmentMode(mode) {
  cfg.segmentMode = mode === 'fixed' ? 'fixed' : 'vad';
  refreshModeUi();
  // 直接通知 offscreen 立即切换（不依赖 storage.onChanged 的时序），同时持久化到 storage.local。
  fireAndForget({ type: 'radio:set-mode', value: cfg.segmentMode });
  fireAndForget({ type: 'radio:set-fixed-ms', value: cfg.fixedSegmentMs });
  persistConfig();
}

function fillSettings() {
  $('setAsrUrl').value = cfg.asrUrl || '';
  $('setAsrModel').value = cfg.asrModel || '';
  if ($('setSourceLang')) $('setSourceLang').value = normalizeSourceLang(cfg.sourceLang);
  $('setDeepseekUrl').value = cfg.deepseekUrl || '';
  $('setDeepseekKey').value = cfg.deepseekKey || '';
  $('setDeepseekModel').value = cfg.deepseekModel || '';
  if ($('setMaxTokens')) $('setMaxTokens').value = String(cfg.maxTokens || DEFAULTS.maxTokens);
  $('setSilenceMs').value = String(cfg.silenceMs || DEFAULTS.silenceMs);
  $('setHistoryCount').value = String(clamp(Number(cfg.historyCount), 0, 12));
  $('setSummaryMode').value = cfg.summaryMode === 'off' ? 'off' : 'auto';
  $('threshold').value = String(clamp(cfg.thresholdDb, -70, -20));
  refreshThresholdUi();
  refreshModeUi();
}

// 把表单同步到 cfg（纯同步，方便在权限请求前不丢失用户手势）
function syncFormToConfig() {
  cfg.asrUrl = $('setAsrUrl').value.trim();
  cfg.asrModel = $('setAsrModel').value.trim();
  cfg.sourceLang = normalizeSourceLang($('setSourceLang') ? $('setSourceLang').value : cfg.sourceLang);
  if ($('setSourceLang')) $('setSourceLang').value = cfg.sourceLang;
  cfg.deepseekUrl = $('setDeepseekUrl').value.trim();
  cfg.deepseekKey = $('setDeepseekKey').value.trim();
  cfg.deepseekModel = $('setDeepseekModel').value.trim();
  const maxTokens = parseInt($('setMaxTokens').value, 10);
  cfg.maxTokens = Number.isFinite(maxTokens) ? clamp(maxTokens, 256, 32768) : DEFAULTS.maxTokens;
  $('setMaxTokens').value = String(cfg.maxTokens);

  const silence = parseInt($('setSilenceMs').value, 10);
  cfg.silenceMs = Number.isFinite(silence) ? clamp(silence, 500, 5000) : DEFAULTS.silenceMs;
  $('setSilenceMs').value = String(cfg.silenceMs);

  const hist = parseInt($('setHistoryCount').value, 10);
  cfg.historyCount = Number.isFinite(hist) ? clamp(hist, 0, 12) : DEFAULTS.historyCount;
  $('setHistoryCount').value = String(cfg.historyCount);
  cfg.summaryMode = $('setSummaryMode') && $('setSummaryMode').value === 'off' ? 'off' : 'auto';

  cfg.thresholdDb = clamp(Math.round(Number($('threshold').value)), -70, -20);
  refreshThresholdUi();
  return cfg;
}

async function persistConfig() {
  syncFormToConfig();
  try {
    await chrome.storage.local.set(storagePatchFromConfig());
  } catch (e) {
    /* ignore */
  }
  flashSaved();
}

async function saveSettingsFromForm() {
  await persistConfig();
}

function originPattern(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.protocol + '//' + u.hostname + '/*';
  } catch (e) {
    return null;
  }
}

// 自定义接口（局域网 IP 等）不在默认 host_permissions 中时，按需申请可选权限
async function ensureHostPermissions() {
  const candidates = [originPattern(cfg.asrUrl), originPattern(cfg.deepseekUrl)];
  const unique = [...new Set(candidates.filter(Boolean))];
  const missing = [];
  for (const p of unique) {
    try {
      const has = await chrome.permissions.contains({ origins: [p] });
      if (!has) missing.push(p);
    } catch (e) {
      /* ignore */
    }
  }
  if (!missing.length) return;
  let granted = false;
  try {
    granted = await chrome.permissions.request({ origins: missing });
  } catch (err) {
    throw new Error('无法请求访问接口地址的权限：' + ((err && err.message) || err));
  }
  if (!granted) {
    throw new Error('未授予访问接口地址的权限，无法开始。请点击「开始监听」并在弹窗中允许访问。');
  }
}

// ---------------------------------------------------------------------------
// 状态与启停
// ---------------------------------------------------------------------------

function applyState(next) {
  const prevStatus = state.status;
  state = { ...state, ...(next || {}) };
  const status = state.status || 'idle';
  const statusChanged = prevStatus !== status;

  $('statusDot').dataset.status = status;
  const text = $('statusText');
  const btn = $('toggleBtn');
  const label = $('toggleLabel');

  btn.classList.remove('danger');

  if (status === 'capturing') {
    text.textContent = '正在监听';
    btn.classList.add('primary');
    btn.classList.remove('danger');
    label.textContent = '停止监听';
    btn.disabled = false;
    btn.setAttribute('aria-pressed', 'true');
  } else if (status === 'starting') {
    text.textContent = '正在启动…';
    btn.classList.add('primary');
    label.textContent = '启动中…';
    btn.disabled = true;
    btn.setAttribute('aria-pressed', 'false');
  } else if (status === 'error') {
    text.textContent = '捕获已停止';
    btn.classList.add('primary');
    label.textContent = '开始监听';
    btn.disabled = startingLocal;
    btn.setAttribute('aria-pressed', 'false');
  } else {
    text.textContent = '未开始监听';
    btn.classList.add('primary');
    label.textContent = '开始监听';
    btn.disabled = startingLocal;
    btn.setAttribute('aria-pressed', 'false');
  }

  const tabInfo = $('tabInfo');
  if ((status === 'capturing' || status === 'starting') && (state.tabTitle || state.tabId)) {
    tabInfo.textContent = '· ' + (state.tabTitle || '标签页 #' + state.tabId);
    tabInfo.title = state.tabTitle || '';
  } else {
    tabInfo.textContent = '';
    tabInfo.title = '';
  }

  const hint = $('targetHint');
  if (status === 'capturing') {
    hint.textContent = '正在捕获该标签页音频并生成双语字幕。';
  } else if (status === 'starting') {
    hint.textContent = '正在连接标签页音频…';
  } else {
    hint.textContent = targetTabLabel
      ? '将捕获：' + targetTabLabel + '（在目标标签页点击扩展图标可更换）'
      : '在要翻译的页面点击扩展图标，再点「开始监听」。';
  }

  if (status !== 'capturing') {
    applyLevel({ active: false });
  }
  const askInput = $('askInput');
  if (askInput) {
    askInput.disabled = status !== 'capturing';
    askInput.placeholder = status === 'capturing'
      ? '监听中可插话纠错，例如：刚才那个名字应该怎么译？'
      : '开始监听后可插话提问（纠错 / 确认）';
  }
  const askForm = $('askForm');
  if (askForm) askForm.classList.toggle('disabled', status !== 'capturing');

  if (status === 'error') {
    if (state.error) showNotice('error', state.error);
  } else if (statusChanged && (status === 'idle' || status === 'starting' || status === 'capturing')) {
    if ($('notice').dataset.level === 'error') showNotice('info', '');
  }
}

function applyLevel(msg) {
  const fill = $('meterFill');
  if (!msg || !msg.active) {
    fill.style.width = '0%';
    fill.classList.remove('speaking');
    $('dbValue').textContent = '-∞ dB';
    return;
  }
  const db = Number(msg.db);
  if (!Number.isFinite(db)) return;
  fill.style.width = pctOfMeter(db).toFixed(1) + '%';
  $('dbValue').textContent = db <= -95 ? '-∞ dB' : db.toFixed(1) + ' dB';
  fill.classList.toggle('speaking', !!msg.speaking);
}

async function currentWindowId() {
  try {
    const w = await chrome.windows.getCurrent();
    if (w && Number.isInteger(w.id)) return w.id;
  } catch (e) {
    /* ignore */
  }
  try {
    const w = await chrome.windows.getLastFocused();
    if (w && Number.isInteger(w.id)) return w.id;
  } catch (e) {
    /* ignore */
  }
  return null;
}

// 目标标签页：当前窗口的活动标签页。
// 侧边栏由 setPanelBehavior({openPanelOnActionClick:true}) 打开，用户点扩展图标即
// 在当前标签页授予 activeTab 调用权限，因此收音目标就是此刻的活动标签页，不依赖点击事件。
async function getTargetTab() {
  const windowId = await currentWindowId();
  try {
    const query = windowId != null ? { active: true, windowId } : { active: true, currentWindow: true };
    const [active] = await chrome.tabs.query(query);
    return active || null;
  } catch (e) {
    return null;
  }
}

async function refreshTargetHint() {
  const tab = await getTargetTab();
  targetTabLabel = '';
  if (tab) {
    let title = tab.title || '';
    if (!title && tab.url) {
      try {
        title = new URL(tab.url).hostname;
      } catch (e) {
        /* ignore */
      }
    }
    targetTabLabel = title || '标签页 #' + tab.id;
  }
  if (state.status !== 'capturing' && state.status !== 'starting') {
    $('targetHint').textContent = targetTabLabel
      ? '将捕获：' + targetTabLabel + '（在目标标签页点击扩展图标可更换）'
      : '在要翻译的页面点击扩展图标，再点「开始监听」。';
  }
}

async function startListening() {
  if (startingLocal) return;
  startingLocal = true;
  $('toggleBtn').disabled = true;
  try {
    syncFormToConfig();
    await persistConfig();
    if (!activeSessionId) {
      try {
        const rs = radioSessions();
        if (rs) {
          const s = await rs.createSession();
          await refreshSessionList();
          await loadSession(s.id);
        }
      } catch (e) {
        /* 会话库不可用时不阻塞监听 */
      }
    }

    if (!/^https?:\/\//i.test(cfg.asrUrl)) {
      throw new Error('请先在设置里填写合法的本地 Whisper 接口地址（http 或 https）。');
    }

    // 权限弹窗必须在用户手势内发起
    await ensureHostPermissions();

    const tab = await getTargetTab();
    if (!tab) {
      throw new Error('未找到目标标签页。请先在要翻译的标签页上点击扩展图标打开侧边栏。');
    }

    targetTabLabel = tab.title || '标签页 #' + tab.id;
    const res = await sendBg({
      type: 'radio:start-capture',
      tabId: tab.id,
      tabTitle: tab.title || '',
      config: { ...cfg }
    });
    if (!res || !res.ok) {
      throw new Error('后台没有接受启动请求，请查看扩展的 Service Worker 日志。');
    }

    if (!(await canTranslate())) {
      showNotice('info', '尚未配置 DeepSeek API Key：字幕只会显示原文，翻译会失败。请在电台设置中填写（也可在主设置里配置 DeepSeek，自动复用）。');
    } else {
      showNotice('info', '');
    }
  } catch (err) {
    showNotice('error', (err && err.message) || String(err));
  } finally {
    startingLocal = false;
    applyState(state);
    refreshTargetHint();
  }
}

async function stopListening() {
  $('toggleBtn').disabled = true;
  await sendBg({ type: 'radio:stop-capture' });
  // 正常情况下后台会广播 idle；若广播丢失，稍后从 storage 兜底刷新一次
  setTimeout(async () => {
    try {
      const { captureState } = await chrome.storage.session.get('captureState');
      if (captureState && (captureState.status === 'idle' || captureState.status === 'error')) {
        const prev = state.status;
        applyState(captureState);
        if ((prev === 'capturing' || prev === 'starting') && activeSessionId) maybeSummarize(activeSessionId, true);
      }
    } catch (e) {
      /* ignore */
    }
  }, 900);
}

// 电台自己的 Key 为空时，只要能读到主侧栏设置里已保存的 DeepSeek Key 就算可翻译
// （读不到也没关系，offscreen 翻译时会再读一次，用户刚在主设置里填的 Key 也能生效）。
async function canTranslate() {
  if (String(cfg.deepseekKey || '').trim()) return true;
  try {
    const { geekSidebarSettings } = await chrome.storage.local.get('geekSidebarSettings');
    const s = geekSidebarSettings;
    if (!s || typeof s !== 'object') return false;
    if (s.providers && typeof s.providers === 'object') {
      const p = s.providers['deepseek-anthropic'];
      return !!(p && String(p.apiKey || '').trim());
    }
    return !!String(s.apiKey || '').trim();
  } catch (e) {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 会话（IndexedDB 持久化：会话列表、消息、提示词、摘要）
// ---------------------------------------------------------------------------

function radioSessions() {
  return typeof globalThis !== 'undefined' && globalThis.RadioSessions ? globalThis.RadioSessions : null;
}

function updatePromptState() {
  const ta = $('sessionPrompt');
  const st = $('promptState');
  if (!ta || !st) return;
  const has = String(ta.value || '').trim().length > 0;
  st.textContent = has ? '已填写' : '未填写';
  st.classList.toggle('on', has);
}

async function refreshSessionList() {
  const rs = radioSessions();
  if (!rs) return;
  try {
    sessionList = await rs.listSessions();
  } catch (e) {
    sessionList = [];
  }
  const sel = $('sessionSelect');
  if (!sel) return;
  sel.textContent = '';
  for (const s of sessionList) {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.title || '未命名会话';
    sel.appendChild(opt);
  }
  if (activeSessionId) sel.value = activeSessionId;
}

async function loadSession(id) {
  const rs = radioSessions();
  if (!rs || !id) return;
  const s = await rs.getSession(id);
  if (!s) return;
  activeSessionId = s.id;
  try {
    await chrome.storage.local.set({ radioActiveSessionId: activeSessionId });
  } catch (e) {
    /* ignore */
  }
  const sel = $('sessionSelect');
  if (sel) sel.value = activeSessionId;
  $('sessionPrompt').value = s.guidePrompt || '';
  updatePromptState();
  $('sessionSummary').value = s.summary || '';
  $('summaryState').textContent = s.summary ? '已生成' : '暂无';
  $('summaryState').classList.toggle('on', !!s.summary);
  await renderSessionMessages(activeSessionId);
  await loadAskHistory(activeSessionId);
}

async function initSessions() {
  const rs = radioSessions();
  if (!rs) {
    $('emptyState').style.display = '';
    return;
  }
  try {
    const stored = await chrome.storage.local.get('radioActiveSessionId');
    const want = stored && stored.radioActiveSessionId ? String(stored.radioActiveSessionId) : '';
    const list = await rs.listSessions();
    let s = want ? await rs.getSession(want) : null;
    if (!s) s = list[0] || (await rs.createSession());
    await loadSession(s.id);
    await refreshSessionList();
  } catch (e) {
    /* 会话库不可用时只显示空状态，不影响翻译本身 */
    $('emptyState').style.display = '';
  }
}

async function renderSessionMessages(id) {
  const rs = radioSessions();
  if (!rs) return;
  let msgs = [];
  try {
    msgs = await rs.listMessages(id);
  } catch (e) {
    msgs = [];
  }
  clearSubtitlesLocal();
  const tr = msgs.filter((m) => m && m.role === 'translation');
  for (const m of tr.slice(-MAX_ITEMS)) {
    upsertSubtitleItem(
      {
        id: m.id,
        ts: m.ts || m.createdAt,
        raw: m.rawEn || '',
        translated: m.zh || '',
        notes: m.notes || '',
        status: m.status || 'done',
        error: m.error || ''
      },
      { silent: true }
    );
  }
  try {
    const list = $('subList');
    list.scrollTop = list.scrollHeight;
  } catch (e) {
    /* ignore */
  }
  autoScroll = true;
  unread = 0;
  $('jumpBtn').hidden = true;
  stickToBottom();
}

async function switchSession(id) {
  if (!id || id === activeSessionId) return;
  try {
    await loadSession(id);
  } catch (e) {
    showNotice('error', '切换会话失败：' + ((e && e.message) || e));
  }
}

async function createNewSession() {
  const rs = radioSessions();
  if (!rs) return;
  try {
    const s = await rs.createSession();
    await refreshSessionList();
    await switchSession(s.id);
  } catch (e) {
    showNotice('error', '新建会话失败：' + ((e && e.message) || e));
  }
}

async function renameCurrentSession() {
  const rs = radioSessions();
  if (!rs || !activeSessionId) return;
  const s = await rs.getSession(activeSessionId);
  if (!s) return;
  const title = window.prompt('会话名称', s.title || '');
  if (title === null) return;
  const t = String(title).trim().slice(0, 60);
  if (!t) return;
  try {
    await rs.updateSession(activeSessionId, { title: t, updatedAt: Date.now() });
    await refreshSessionList();
  } catch (e) {
    showNotice('error', '重命名失败：' + ((e && e.message) || e));
  }
}

async function deleteCurrentSession() {
  const rs = radioSessions();
  if (!rs || !activeSessionId) return;
  const s = await rs.getSession(activeSessionId);
  if (!s) return;
  if (!window.confirm('删除会话「' + (s.title || '') + '」及其全部记录？此操作不可恢复。')) return;
  try {
    await rs.deleteSession(activeSessionId);
    const list = await rs.listSessions();
    let next = list[0];
    if (!next) next = await rs.createSession();
    await refreshSessionList();
    await loadSession(next.id);
  } catch (e) {
    showNotice('error', '删除会话失败：' + ((e && e.message) || e));
  }
}

async function savePromptDebounced() {
  const rs = radioSessions();
  if (!rs || !activeSessionId) return;
  updatePromptState();
  const text = String($('sessionPrompt').value || '');
  try {
    await rs.updateSession(activeSessionId, { guidePrompt: text, updatedAt: Date.now() });
  } catch (e) {
    /* ignore */
  }
}

// 收到一条字幕：写进会话库（pending→done 按 id 更新），只有当前会话才渲染
async function handleSubtitleMessage(item) {
  if (!item) return;
  const rs = radioSessions();
  const sid = item.sessionId || activeSessionId || '';
  if (rs && sid) {
    try {
      await rs.upsertMessage(sid, {
        id: item.id,
        role: 'translation',
        rawEn: item.raw || '',
        zh: item.translated || '',
        notes: item.notes || '',
        status: item.status || 'pending',
        error: item.error || '',
        mode: item.mode || 'radio',
        ts: item.ts || Date.now()
      });
    } catch (e) {
      /* 会话被删除等情况忽略，不打断字幕显示 */
    }
  }
  if (sid && sid !== activeSessionId) return;
  upsertSubtitleItem(item);
  if (item.status === 'done' && sid) maybeSummarize(sid, false);
}

// ---------------------------------------------------------------------------
// 插话纠错：监听中向模型提问（纠错译名 / 确认漏听），回答以气泡显示，并写进当前会话
// ---------------------------------------------------------------------------

function releaseAskAutoScroll() {
  askStick = false;
  if (askStickRaf) {
    cancelAnimationFrame(askStickRaf);
    askStickRaf = 0;
  }
}

// 贴底：只在跟随状态（askStick）下滚动，写完后再补一帧，覆盖气泡换行引起的高度变化。
function stickAskToBottom() {
  if (!askStick) return;
  const box = $('askHistory');
  if (!box || box.hidden) return;
  box.scrollTop = box.scrollHeight;
  askAutoScrollTop = box.scrollTop;
  askAutoScrollAt = perfNow();
  if (askStickRaf) return;
  askStickRaf = requestAnimationFrame(() => {
    askStickRaf = 0;
    if (!askStick) return;
    const b = $('askHistory');
    if (!b || b.hidden) return;
    b.scrollTop = b.scrollHeight;
    askAutoScrollTop = b.scrollTop;
    askAutoScrollAt = perfNow();
  });
}

function renderAskBubbles() {
  const box = $('askHistory');
  if (!box) return;
  box.textContent = '';
  const list = askItems.slice(-4);
  for (const it of list) {
    const pair = document.createElement('div');
    pair.className = 'ask-pair';
    const q = document.createElement('div');
    q.className = 'ask-bubble ask-q';
    q.textContent = it.q;
    const a = document.createElement('div');
    a.className = 'ask-bubble ' + (it.status === 'error' ? 'ask-a ask-err' : 'ask-a');
    a.textContent = it.status === 'pending' ? '思考中…' : it.status === 'error' ? (it.error || '插话失败') : (it.a || '');
    pair.appendChild(q);
    pair.appendChild(a);
    box.appendChild(pair);
  }
  box.hidden = list.length === 0;
  if (list.length > 0) stickAskToBottom();
}

async function loadAskHistory(sid) {
  askStick = true;
  askItems = [];
  askPending = null;
  const rs = radioSessions();
  if (rs && sid) {
    try {
      const msgs = await rs.listMessages(sid);
      let last = null;
      for (const m of msgs) {
        if (!m) continue;
        if (m.role === 'interjection') {
          last = { id: m.id || '', q: m.content || m.text || '', a: '', status: 'done', error: '' };
          askItems.push(last);
        } else if (m.role === 'assistant' && last) {
          last.a = m.content || m.text || '';
          last = null;
        }
      }
    } catch (e) {
      askItems = [];
    }
  }
  renderAskBubbles();
}

function handleInterjectionMessage(msg) {
  const id = String(msg.id || '');
  const sid = msg.sessionId || activeSessionId || '';
  const item = askItems.find((x) => x.id === id) || (askPending && askPending.id === id ? askPending : null);
  (async () => {
    const rs = radioSessions();
    if (msg.status === 'done' && msg.answer && rs && sid) {
      try {
        const ts = msg.ts || Date.now();
        await rs.upsertMessage(sid, { id: id + '-q', role: 'interjection', content: msg.question || (item && item.q) || '', ts });
        await rs.upsertMessage(sid, { id: id + '-a', role: 'assistant', content: msg.answer, ts: ts + 1 });
      } catch (e) {
        /* 会话被删除等情况忽略 */
      }
    }
    if (item) {
      if (msg.status === 'done') {
        item.a = msg.answer || '';
        item.status = 'done';
        item.error = '';
      } else {
        item.status = 'error';
        item.error = msg.error || '插话失败';
      }
      if (askPending && askPending.id === id) askPending = null;
      if (sid === activeSessionId) renderAskBubbles();
    } else if (sid === activeSessionId && msg.status === 'error') {
      showNotice('error', msg.error || '插话失败');
    }
  })();
}

async function submitAsk() {
  const input = $('askInput');
  if (!input) return;
  if (state.status !== 'capturing') {
    showNotice('info', '开始监听后才能插话纠错');
    return;
  }
  const q = String(input.value || '').trim().slice(0, 500);
  if (!q) return;
  if (askPending) {
    showNotice('info', '上一条插话还在回答中，请稍候…');
    return;
  }
  if (!activeSessionId) {
    try {
      await createNewSession();
    } catch (e) {
      /* ignore */
    }
  }
  const id = 'ask-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
  const item = { id, q, a: '', status: 'pending', error: '' };
  askPending = item;
  askItems.push(item);
  renderAskBubbles();
  input.value = '';
  const res = await sendAsk({ type: 'radio:ask', id, question: q, sessionId: activeSessionId });
  if (!res || !res.ok) {
    item.status = 'error';
    item.error = (res && res.error) || '插话发送失败（请确认正在监听）';
    if (askPending === item) askPending = null;
    renderAskBubbles();
  }
}

// ---------------------------------------------------------------------------
// 会话摘要：每累积 SUMMARY_EVERY 条新译文，或停止监听时更新一次
// ---------------------------------------------------------------------------

async function resolvePanelDeepseekKey() {
  const own = String(cfg.deepseekKey || '').trim().replace(/^Bearer\s+/i, '');
  if (own) return own;
  try {
    const s = (await chrome.storage.local.get('geekSidebarSettings')).geekSidebarSettings;
    if (!s || typeof s !== 'object') return '';
    if (s.providers && typeof s.providers === 'object') {
      const p = s.providers['deepseek-anthropic'];
      return String((p && p.apiKey) || '').trim();
    }
    return String(s.apiKey || '').trim();
  } catch (e) {
    return '';
  }
}

function normalizeChatUrl(rawUrl) {
  let url = String(rawUrl || '').trim() || 'https://api.deepseek.com/chat/completions';
  if (/^https?:\/\/api\.deepseek\.com\/(anthropic(\/v1\/messages)?|v1\/messages)\/?$/i.test(url)) {
    url = 'https://api.deepseek.com/chat/completions';
  }
  return url;
}

async function requestSummary(session, batch, key) {
  const lines = [];
  if (session.summary) {
    lines.push('【已有摘要（较早内容）】');
    lines.push(session.summary);
    lines.push('');
  }
  lines.push('【新增对话（按时间顺序）】');
  batch.forEach((m) => {
    lines.push('EN: ' + String(m.rawEn || '').slice(0, 400));
    lines.push('ZH: ' + String(m.zh || '').slice(0, 400));
  });
  const model = String(cfg.deepseekModel || 'deepseek-chat').trim() || 'deepseek-chat';
  const body = {
    model,
    temperature: 0.2,
    max_tokens: 500,
    stream: false,
    messages: [
      {
        role: 'system',
        content:
          '你是实时翻译会话的摘要助手。把给定的对话压缩成不超过 200 字的中文摘要，供后续翻译参考。保留人物、称呼、专名、术语的固定译法与语气要点，按时间顺序，不编造。只输出摘要正文。'
      },
      { role: 'user', content: lines.join('\n') }
    ]
  };
  const res = await fetch(normalizeChatUrl(cfg.deepseekUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify(body)
  });
  if (!res.ok) return '';
  const data = await res.json();
  const choice = data && data.choices && data.choices[0];
  const content = String(
    (choice && choice.message && (choice.message.content || choice.message.reasoning_content)) || ''
  ).trim();
  return content.slice(0, 400);
}

async function summarizeSession(sid, opts) {
  const force = !!(opts && opts.force);
  const rs = radioSessions();
  if (!sid || !rs) return;
  if (cfg.summaryMode === 'off') return;
  if (summarizingSessionId) {
    if (force) pendingForceSummary = sid;
    return;
  }
  summarizingSessionId = sid;
  try {
    const s = await rs.getSession(sid);
    if (!s) return;
    const msgs = await rs.listMessages(sid);
    const since = s.summaryUpToSeq || 0;
    const fresh = msgs.filter(
      (m) => m && m.role === 'translation' && m.status === 'done' && m.zh && (m.seq || 0) > since
    );
    if (!fresh.length) return;
    if (!force && fresh.length < SUMMARY_EVERY) return;
    const key = await resolvePanelDeepseekKey();
    if (!key) return;
    const batch = fresh.slice(-40);
    const text = await requestSummary(s, batch, key);
    if (!text) return;
    await rs.updateSession(sid, {
      summary: text,
      summaryUpToSeq: batch[batch.length - 1].seq || 0,
      updatedAt: Date.now()
    });
    if (sid === activeSessionId) {
      $('sessionSummary').value = text;
      $('summaryState').textContent = '已生成';
      $('summaryState').classList.add('on');
    }
  } catch (e) {
    /* 摘要失败不影响翻译 */
  } finally {
    summarizingSessionId = null;
    if (pendingForceSummary) {
      const p = pendingForceSummary;
      pendingForceSummary = null;
      setTimeout(() => maybeSummarize(p, true), 0);
    }
  }
}

function maybeSummarize(sid, force) {
  summarizeSession(sid, { force }).catch(() => {});
}

// ---------------------------------------------------------------------------
// 字幕渲染
// ---------------------------------------------------------------------------

function updateSubEl(art, item) {
  art.dataset.status = item.status || 'pending';
  art.dataset.id = item.id;
  art.querySelector('.sub-time').textContent = formatTime(item.ts);
  art.querySelector('.sub-raw').textContent = item.raw || '';

  const badge = art.querySelector('.sub-badge');
  const zh = art.querySelector('.sub-zh');
  const notes = art.querySelector('.sub-notes');

  if (item.status === 'done') {
    badge.textContent = '已翻译';
    zh.textContent = item.translated || '';
    const hasNotes = !!item.notes;
    notes.hidden = !hasNotes;
    notes.textContent = hasNotes ? item.notes : '';
  } else if (item.status === 'error') {
    badge.textContent = '翻译失败';
    zh.textContent = item.error || '翻译失败';
    notes.hidden = true;
    notes.textContent = '';
  } else {
    badge.textContent = '翻译中…';
    zh.textContent = '';
    notes.hidden = true;
    notes.textContent = '';
  }
}

function perfNow() {
  return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
}

// 记住“我们自己刚把列表滚到哪”：scroll 事件据此区分程序性滚动与用户滚动
function markAutoScrollPos(list) {
  list.scrollTop = list.scrollHeight;
  lastAutoScrollTop = list.scrollTop; // 读取浏览器 clamp 之后的真实值
  lastAutoScrollAt = perfNow();
}

// 贴底跟随：只在“跟随状态”下滚动。新字幕、译文从“翻译中”变“已翻译”
// （条目被撑高）都走这里。用户一旦用滚轮/鼠标/触摸接管，stopAutoScroll()
// 立刻置 autoScroll=false 并取消这里排队的 rAF —— 不跟用户抢滚动。
function stickToBottom() {
  if (!autoScroll) return;
  const list = $('subList');
  if (!list) return;
  markAutoScrollPos(list);
  if (stickRaf) return;
  stickRaf = requestAnimationFrame(() => {
    stickRaf = 0;
    if (!autoScroll) return;
    const l = $('subList');
    if (!l) return;
    markAutoScrollPos(l);
    // 再补一帧：译文换行、字体回退可能让高度在同一帧之后继续变化
    stickRaf = requestAnimationFrame(() => {
      stickRaf = 0;
      if (!autoScroll) return;
      const l2 = $('subList');
      if (l2) markAutoScrollPos(l2);
    });
  });
}

function stopAutoScroll() {
  autoScroll = false;
  if (stickRaf) {
    cancelAnimationFrame(stickRaf);
    stickRaf = 0;
  }
}

function atListBottom(list) {
  return list.scrollHeight - list.scrollTop - list.clientHeight <= 1.5;
}

function handleNewItem() {
  if (autoScroll) {
    stickToBottom();
  } else {
    unread += 1;
    const b = $('jumpBtn');
    b.hidden = false;
    b.textContent = '↓ ' + unread + ' 条新字幕';
  }
}

function upsertSubtitleItem(rawItem, opts = {}) {
  if (!rawItem || !rawItem.id) return;
  const item = { ...rawItem };
  let idx = items.findIndex((x) => x.id === item.id);
  let isNew = false;
  if (idx >= 0) {
    items[idx] = { ...items[idx], ...item };
  } else {
    items.push(item);
    idx = items.length - 1;
    isNew = true;
  }

  if (items.length > MAX_ITEMS) {
    const removed = items.splice(0, items.length - MAX_ITEMS);
    for (const r of removed) {
      const node = itemEls.get(r.id);
      if (node) node.remove();
      itemEls.delete(r.id);
    }
    idx = items.findIndex((x) => x.id === item.id);
  }

  const merged = items[idx];
  let art = itemEls.get(merged.id);
  if (!art) {
    const frag = $('radioSubItemTemplate').content.cloneNode(true);
    art = frag.querySelector('.sub-item');
    itemEls.set(merged.id, art);
    $('subList').appendChild(art);
  }
  updateSubEl(art, merged);
  $('emptyState').style.display = 'none';
  $('subCount').textContent = String(items.length);

  // 非新条目也会变高（pending → done 撑出中文译文），同样要贴底
  if (!opts.silent) stickToBottom();
  if (isNew && !opts.silent) handleNewItem();
}

function clearSubtitlesLocal() {
  items = [];
  itemEls.clear();
  unread = 0;
  autoScroll = true;
  root.querySelectorAll('#subList .sub-item').forEach((n) => n.remove());
  $('emptyState').style.display = '';
  $('subCount').textContent = '0';
  $('jumpBtn').hidden = true;
}

async function loadSubtitles() {
  try {
    const { subtitles } = await chrome.storage.session.get('subtitles');
    if (Array.isArray(subtitles) && subtitles.length) {
      // 清掉旧节点，避免重复
      root.querySelectorAll('#subList .sub-item').forEach((n) => n.remove());
      itemEls.clear();
      items = [];
      for (const it of subtitles.slice(-MAX_ITEMS)) {
        if (it && it.id) upsertSubtitleItem(it, { silent: true });
      }
      const list = $('subList');
      list.scrollTop = list.scrollHeight;
      autoScroll = true;
      stickToBottom();
    } else {
      $('emptyState').style.display = '';
    }
  } catch (e) {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// 术语速查表
// ---------------------------------------------------------------------------

function renderTerms() {
  const data = globalThis.RADIO_TERMS;
  const mount = $('termsMount');
  if (!mount) return;
  mount.textContent = '';
  if (!data) return;

  if (data.disclaimer) {
    const p = document.createElement('p');
    p.className = 'terms-note';
    p.textContent = data.disclaimer;
    mount.appendChild(p);
  }

  const addSection = (title, rows) => {
    if (!Array.isArray(rows) || !rows.length) return;
    const h = document.createElement('h4');
    h.textContent = title;
    mount.appendChild(h);
    const dl = document.createElement('dl');
    dl.className = 'terms-dl';
    for (const [k, v] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v;
      dl.append(dt, dd);
    }
    mount.appendChild(dl);
  };

  addSection('10-codes', data.tenCodes);
  addSection('响应等级', data.responseCodes);
  addSection('常见缩写与术语', data.terms);
}

// ---------------------------------------------------------------------------
// 事件绑定与初始化
// ---------------------------------------------------------------------------

function openDrawer() {
  $('drawer').classList.add('open');
  $('drawer').setAttribute('aria-hidden', 'false');
  $('drawerBackdrop').classList.add('open');
}

function closeDrawer() {
  $('drawer').classList.remove('open');
  $('drawer').setAttribute('aria-hidden', 'true');
  $('drawerBackdrop').classList.remove('open');
}

function bindEvents() {
  $('toggleBtn').addEventListener('click', () => {
    if (state.status === 'capturing') {
      stopListening();
      return;
    }
    if (state.status === 'starting') return;
    startListening();
  });

  $('clearBtn').addEventListener('click', async () => {
    clearSubtitlesLocal();
    fireAndForget({ type: 'radio:clear-subtitles' });
    try {
      const rs = radioSessions();
      if (rs && activeSessionId) {
        await rs.clearMessages(activeSessionId);
        askItems = [];
        askStick = true;
        renderAskBubbles();
        $('sessionSummary').value = '';
        $('summaryState').textContent = '暂无';
        $('summaryState').classList.remove('on');
      }
    } catch (e) {
      /* ignore */
    }
    try {
      await chrome.storage.session.set({ subtitles: [] });
    } catch (e) {
      /* ignore */
    }
  });

  $('threshold').addEventListener('input', () => {
    const value = clamp(Math.round(Number($('threshold').value)), -70, -20);
    cfg.thresholdDb = value;
    refreshThresholdUi();
    // 实时生效：直接通知 offscreen 更新阈值
    fireAndForget({ type: 'radio:set-threshold', value });
    clearTimeout(thresholdSaveTimer);
    thresholdSaveTimer = setTimeout(async () => {
      try {
        await chrome.storage.local.set({ radioThresholdDb: value });
        flashSaved();
      } catch (e) {
        /* ignore */
      }
    }, 180);
  });

  $('radioModeVad').addEventListener('click', () => setSegmentMode('vad'));
  $('radioModeFixed').addEventListener('click', () => setSegmentMode('fixed'));
  $('radioFixedSec').addEventListener('change', () => {
    const sec = Math.round(clamp(Number($('radioFixedSec').value), 3, 60));
    cfg.fixedSegmentMs = sec * 1000;
    setSegmentMode(cfg.segmentMode);
  });

  // 会话栏
  $('sessionSelect').addEventListener('change', () => switchSession($('sessionSelect').value));
  $('sessionNewBtn').addEventListener('click', () => createNewSession());
  $('sessionRenameBtn').addEventListener('click', () => renameCurrentSession());
  $('sessionDeleteBtn').addEventListener('click', () => deleteCurrentSession());
  $('sessionPrompt').addEventListener('input', () => {
    updatePromptState();
    clearTimeout(promptSaveTimer);
    promptSaveTimer = setTimeout(savePromptDebounced, 450);
  });
  $('sessionPrompt').addEventListener('blur', () => {
    clearTimeout(promptSaveTimer);
    savePromptDebounced();
  });

  // 插话纠错
  $('askForm').addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitAsk();
  });
  $('askInput').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      submitAsk();
    }
  });

  const settingInputs = [
    'setAsrUrl',
    'setAsrModel',
    'setSourceLang',
    'setDeepseekUrl',
    'setDeepseekKey',
    'setDeepseekModel',
    'setMaxTokens',
    'setSilenceMs',
    'setHistoryCount',
    'setSummaryMode'
  ];
  for (const id of settingInputs) {
    $(id).addEventListener('change', () => {
      saveSettingsFromForm();
    });
  }

  $('settingsBtn').addEventListener('click', openDrawer);
  if ($('testConnBtn')) $('testConnBtn').addEventListener('click', runConnectionTests);
  $('drawerClose').addEventListener('click', closeDrawer);
  $('drawerBackdrop').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    if ($('drawer').classList.contains('open')) {
      closeDrawer();
      return;
    }
    if (isOverlayOpen()) closeOverlay();
  });

  $('toggleKeyBtn').addEventListener('click', () => {
    const input = $('setDeepseekKey');
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    $('toggleKeyBtn').textContent = show ? '隐藏' : '显示';
  });

  $('subList').addEventListener('scroll', () => {
    const list = $('subList');
    // 用户自己滚回最底部 → 恢复跟随
    if (atListBottom(list)) {
      autoScroll = true;
      unread = 0;
      $('jumpBtn').hidden = true;
      return;
    }
    // 只有落在我们刚滚到的位置附近才算程序性滚动；其余位置变化一律视为
    // 用户接管，立即停止跟随（不会再被新消息拽回底部）。
    const programmatic = Math.abs(list.scrollTop - lastAutoScrollTop) <= 1 && perfNow() - lastAutoScrollAt < 250;
    if (!programmatic && autoScroll) stopAutoScroll();
  });

  $('jumpBtn').addEventListener('click', () => {
    autoScroll = true;
    unread = 0;
    $('jumpBtn').hidden = true;
    stickToBottom();
  });

  // 用户一动手就交出滚动控制权：向上滚轮立刻停；按下（拖动滚动条 / 选中文字）、
  // 触摸同理。之后滚回最底部会自动恢复跟随，或者点“↓ N 条新字幕”跳到底部。
  $('subList').addEventListener('wheel', (e) => {
    if (e.deltaY < 0) stopAutoScroll();
  }, { passive: true });
  $('subList').addEventListener('pointerdown', () => stopAutoScroll(), { passive: true });
  $('subList').addEventListener('touchstart', () => stopAutoScroll(), { passive: true });

  // 插话纠错区：新问答出现/回答填充时贴底（在 renderAskBubbles 里调用）。
  // 用户用滚轮往上翻、拖动滚动条或触摸拖动时，交给用户控制，不再把人拽回底部；
  // 滚回最底部后恢复跟随。判断“程序性滚动”的办法与字幕列表相同。
  const askBox = $('askHistory');
  if (askBox) {
    askBox.addEventListener('scroll', () => {
      if (askBox.hidden) return;
      if (atListBottom(askBox)) {
        askStick = true;
        return;
      }
      const programmatic = Math.abs(askBox.scrollTop - askAutoScrollTop) <= 1 && perfNow() - askAutoScrollAt < 250;
      if (!programmatic && askStick) releaseAskAutoScroll();
    });
    askBox.addEventListener('wheel', (e) => {
      if (e.deltaY < 0) releaseAskAutoScroll();
    }, { passive: true });
    // 面板隐藏期间渲染插话时布局高度为 0，scrollTop 设不进去；面板显示 / 改变尺寸时补一次贴底。
    if (typeof ResizeObserver !== 'undefined') {
      try {
        const askRo = new ResizeObserver(() => {
          if (askStick) stickAskToBottom();
        });
        askRo.observe(askBox);
      } catch (e) {
        /* ignore */
      }
    }
  }

  // 兜底：列表 DOM 任何变化（新增、译文/注释渲染）、容器尺寸变化（打开面板、
  // 拖动侧栏宽度）时，只要仍在跟随状态就重新贴底。用户上滑后 autoScroll 为
  // false，这里不会再把人拽回去。
  try {
    const list = $('subList');
    if (list && typeof MutationObserver !== 'undefined') {
      const mo = new MutationObserver(() => {
        if (autoScroll) stickToBottom();
      });
      mo.observe(list, { childList: true, subtree: true, characterData: true });
    }
    if (list && typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => {
        if (autoScroll) stickToBottom();
      });
      ro.observe(list);
    }
  } catch (e) {
    /* ignore */
  }

  window.addEventListener('focus', () => {
    refreshTargetHint();
  });

  if (chrome.tabs && chrome.tabs.onActivated) {
    chrome.tabs.onActivated.addListener(() => {
      refreshTargetHint();
    });
  }
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || typeof msg !== 'object') return;
  if (sender && sender.id && sender.id !== chrome.runtime.id) return;

  if (msg.type === 'radio:capture-state' && msg.state) {
    const prev = state.status;
    const next = msg.state.status;
    applyState(msg.state);
    if ((prev === 'capturing' || prev === 'starting') && (next === 'idle' || next === 'error') && activeSessionId) {
      // 停止监听后自动更新一次摘要
      maybeSummarize(activeSessionId, true);
    }
  } else if (msg.type === 'radio:subtitle' && msg.item) {
    handleSubtitleMessage(msg.item);
  } else if (msg.type === 'radio:subtitles-cleared') {
    clearSubtitlesLocal();
  } else if (msg.type === 'radio:level') {
    applyLevel(msg);
  } else if (msg.type === 'radio:notice') {
    if (msg.level === 'clear') showNotice('info', '');
    else showNotice(msg.level || 'info', msg.text || '');
  } else if (msg.type === 'radio:interjection') {
    handleInterjectionMessage(msg);
  }
});

async function init() {
  try {
    const stored = await chrome.storage.local.get(Object.keys(STORAGE_KEYS));
    cfg = { ...DEFAULTS, ...pickConfigFromStorage(stored) };
    if (stored && String(stored.radioAsrUrl || '').trim() === LEGACY_DEFAULT_ASR_URL) {
      try {
        await chrome.storage.local.set({ radioAsrUrl: cfg.asrUrl });
      } catch (e) {
        /* 写回失败不影响本次使用新地址，下次加载还会再迁移 */
      }
    }
    cfg.thresholdDb = clamp(cfg.thresholdDb, -70, -20);
    cfg.silenceMs = clamp(cfg.silenceMs, 500, 5000);
    cfg.historyCount = Number.isFinite(Number(cfg.historyCount))
      ? clamp(Math.round(Number(cfg.historyCount)), 0, 12)
      : DEFAULTS.historyCount;
    cfg.summaryMode = cfg.summaryMode === 'off' ? 'off' : 'auto';
    cfg.sourceLang = normalizeSourceLang(cfg.sourceLang);
    cfg.segmentMode = cfg.segmentMode === 'fixed' ? 'fixed' : 'vad';
    cfg.fixedSegmentMs = Number.isFinite(Number(cfg.fixedSegmentMs))
      ? clamp(Number(cfg.fixedSegmentMs), 3000, 60000)
      : DEFAULTS.fixedSegmentMs;
    cfg.maxTokens = Number.isFinite(Number(cfg.maxTokens))
      ? clamp(Math.round(Number(cfg.maxTokens)), 256, 32768)
      : DEFAULTS.maxTokens;
  } catch (e) {
    cfg = { ...DEFAULTS };
  }

  fillSettings();
  renderTerms();
  renderAskBubbles();
  bindEvents();

  try {
    const { captureState } = await chrome.storage.session.get('captureState');
    if (captureState && typeof captureState === 'object') {
      state = { ...state, ...captureState };
    }
  } catch (e) {
    /* ignore */
  }
  applyState(state);
  await initSessions();
  await refreshTargetHint();
}

// ---------------------------------------------------------------------------
// 集成到主侧栏：挂载到 #radioHost 的 Shadow DOM，并接管顶栏的电台开关按钮
// ---------------------------------------------------------------------------

function isOverlayOpen() {
  const overlay = document.getElementById('radioOverlay');
  return !!overlay && !overlay.hidden;
}

function openOverlay() {
  const overlay = document.getElementById('radioOverlay');
  const btn = document.getElementById('btnRadio');
  if (!overlay) return;
  overlay.hidden = false;
  if (btn) {
    btn.classList.add('active');
    btn.setAttribute('aria-expanded', 'true');
  }
  // 打开电台时把主侧栏的浮层先收起来，避免关闭电台后突然冒出旧浮层
  for (const id of ['settingsOverlay', 'historyOverlay', 'memoryOverlay']) {
    const el = document.getElementById(id);
    if (el) el.hidden = true;
  }
  if (root) {
    refreshTargetHint();
    requestAnimationFrame(() => {
      stickToBottom();
      // 打开面板时布局才恢复，插话区也要重新贴底到最新一条
      askStick = true;
      stickAskToBottom();
    });
  }
}

function closeOverlay() {
  const overlay = document.getElementById('radioOverlay');
  const btn = document.getElementById('btnRadio');
  if (overlay) overlay.hidden = true;
  if (btn) {
    btn.classList.remove('active');
    btn.setAttribute('aria-expanded', 'false');
  }
}

function toggleOverlay() {
  if (isOverlayOpen()) closeOverlay();
  else openOverlay();
}

function mountRadioPanel() {
  const host = document.getElementById('radioHost');
  const overlay = document.getElementById('radioOverlay');
  const tpl = document.getElementById('radioTemplate');
  if (!host || !overlay || !tpl) return;

  root = host.attachShadow({ mode: 'open' });
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = 'radio-panel.css';
  root.appendChild(link);
  root.appendChild(tpl.content.cloneNode(true));

  const openBtn = document.getElementById('btnRadio');
  if (openBtn) {
    openBtn.addEventListener('click', toggleOverlay);
    openBtn.setAttribute('aria-expanded', 'false');
  }
  const closeBtn = $('radioCloseBtn');
  if (closeBtn) closeBtn.addEventListener('click', closeOverlay);

  init().catch((err) => {
    console.error('radio panel init failed', err);
    try {
      showNotice('error', '电台面板初始化失败：' + ((err && err.message) || err));
    } catch (e) {
      /* ignore */
    }
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mountRadioPanel);
} else {
  mountRadioPanel();
}

})();
