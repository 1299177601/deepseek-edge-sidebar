(() => {
  'use strict';

  const STORAGE_KEY = 'geekSidebarState';
  const SETTINGS_KEY = 'geekSidebarSettings';
  const DEFAULT_MODEL = Providers.get(Providers.DEFAULT).defaultModel;
  const DEFAULT_MAX_TOKENS = 4096;
  const MAX_CONVERSATIONS = 50;
  const MAX_PAGE_CHARS = 12000;
  const MAX_PENDING_IMAGES = 4;
  const MAX_IMAGE_DIM = 1280;
  const IMAGE_QUALITY = 0.78;
  const DEFAULT_SHORTCUT = 'Ctrl+Shift+Y';
  const THINK_LINE_STAGGER_MS = 35;
  const THINK_LINE_MAX_STAGGER = 30;
  const EFFORTS = ['off', 'low', 'high', 'max'];
  const DEFAULT_EFFORT = 'high';

  const $ = (id) => document.getElementById(id);
  const ui = {
    modelBadge: $('modelBadge'),
    btnNew: $('btnNew'),
    btnHistory: $('btnHistory'),
    btnClear: $('btnClear'),
    btnSettings: $('btnSettings'),
    btnMemory: $('btnMemory'),
    memoryHint: $('memoryHint'),
    btnPageToggle: $('btnPageToggle'),
    pageToggleState: $('pageToggleState'),
    btnReadOnce: $('btnReadOnce'),
    btnScreenshot: $('btnScreenshot'),
    shortcutLabel: $('shortcutLabel'),
    selectEffort: $('selectEffort'),
    cacheBar: $('cacheBar'),
    cacheText: $('cacheText'),
    attachments: $('attachments'),
    chatScroll: $('chatScroll'),
    emptyState: $('emptyState'),
    messages: $('messages'),
    notice: $('notice'),
    input: $('input'),
    btnSend: $('btnSend'),
    sendIcon: $('sendIcon'),
    stopIcon: $('stopIcon'),
    historyOverlay: $('historyOverlay'),
    historyList: $('historyList'),
    btnCloseHistory: $('btnCloseHistory'),
    settingsOverlay: $('settingsOverlay'),
    selectProvider: $('selectProvider'),
    labelApiKey: $('labelApiKey'),
    inputApiKey: $('inputApiKey'),
    inputBaseUrl: $('inputBaseUrl'),
    baseUrlHint: $('baseUrlHint'),
    modelHint: $('modelHint'),
    endpointValue: $('endpointValue'),
    inputModel: $('inputModel'),
    btnToggleKey: $('btnToggleKey'),
    inputShortcut: $('inputShortcut'),
    btnResetShortcut: $('btnResetShortcut'),
    btnSaveSettings: $('btnSaveSettings'),
    btnCloseSettings: $('btnCloseSettings'),
    toast: $('toast'),
  };

  let settings = {
    provider: Providers.DEFAULT,
    providers: {},
    apiKey: '',
    baseUrl: Providers.get(Providers.DEFAULT).defaultBaseUrl,
    model: DEFAULT_MODEL,
    maxTokens: DEFAULT_MAX_TOKENS,
    pageContext: false,
    screenshotShortcut: DEFAULT_SHORTCUT,
    reasoningEffort: DEFAULT_EFFORT,
  };
  let store = { conversations: [], activeId: null };

  let streaming = false;
  let sending = false;
  let streamingMsg = null;
  let streamingConv = null;
  let streamRefs = null;
  let abortController = null;
  let saveTimer = null;
  let toastTimer = null;
  let stickToBottom = true;
  let pendingImages = [];
  let pendingContext = null;
  let readingPage = false;
  let capturing = false;
  let shortcutRecording = false;
  let memoryState = MemoryCore.createDefaultState();
  let memorySaveTimer = null;
  let providerDrafts = {};
  let providerFormId = null;

  // ---------------- 基础工具 ----------------

  function uid() {
    if (globalThis.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function now() {
    return Date.now();
  }

  function makeConversation() {
    const ts = now();
    return { id: uid(), title: '新对话', messages: [], createdAt: ts, updatedAt: ts };
  }

  function activeConversation() {
    const found = store.conversations.find((c) => c.id === store.activeId);
    if (found) return found;
    const conv = makeConversation();
    store.conversations.unshift(conv);
    store.activeId = conv.id;
    return conv;
  }

  function titleFromText(text) {
    const oneLine = String(text).replace(/\s+/g, ' ').trim();
    if (!oneLine) return '新对话';
    return oneLine.length > 24 ? oneLine.slice(0, 24) + '…' : oneLine;
  }

  function formatTime(ts) {
    const d = new Date(ts || now());
    const today = new Date();
    const sameDay =
      d.getFullYear() === today.getFullYear() &&
      d.getMonth() === today.getMonth() &&
      d.getDate() === today.getDate();
    if (sameDay) {
      return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    }
    return d.getMonth() + 1 + '/' + d.getDate();
  }

  function showToast(text) {
    ui.toast.textContent = text;
    ui.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      ui.toast.hidden = true;
    }, 1800);
  }

  function showNotice(text) {
    ui.notice.textContent = text || '';
    ui.notice.hidden = !text;
  }

  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 400);
  }

  function saveNow() {
    clearTimeout(saveTimer);
    saveTimer = null;
    try {
      const pending = chrome.storage.local.set({ [STORAGE_KEY]: store });
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch (_) {
      // 存储失败时忽略，不阻塞对话
    }
  }

  function trimConversations() {
    if (store.conversations.length <= MAX_CONVERSATIONS) return;
    const sorted = [...store.conversations].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const keep = new Set([store.activeId, ...sorted.slice(0, MAX_CONVERSATIONS - 1).map((c) => c.id)]);
    store.conversations = store.conversations.filter((c) => keep.has(c.id));
  }

  function extractErrorMessage(text) {
    try {
      const j = JSON.parse(text);
      if (j && j.error) {
        if (typeof j.error === 'string') return j.error;
        if (typeof j.error.message === 'string') return j.error.message;
      }
      if (j && typeof j.message === 'string') return j.message;
    } catch (_) {
      // 不是 JSON
    }
    return '';
  }

  // ---------------- 快捷键 ----------------

  const MODIFIER_KEYS = ['Control', 'Shift', 'Alt', 'Meta'];

  function isModifierKey(key) {
    return MODIFIER_KEYS.indexOf(key) !== -1;
  }

  function eventToShortcut(e) {
    if (!e || !e.key || isModifierKey(e.key)) return null;
    const mods = [];
    if (e.ctrlKey) mods.push('Ctrl');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    if (e.metaKey) mods.push('Meta');
    if (mods.indexOf('Ctrl') === -1 && mods.indexOf('Alt') === -1 && mods.indexOf('Meta') === -1) {
      return null; // 至少需要一个主修饰键，避免和普通输入冲突
    }
    const k = e.key;
    let key = '';
    if (k.length === 1) key = k.toUpperCase();
    else if (/^F([1-9]|1[0-2])$/.test(k)) key = k;
    else if (['PrintScreen', 'Insert', 'Delete', 'Home', 'End', 'PageUp', 'PageDown', 'Pause'].indexOf(k) !== -1) key = k;
    else return null;
    return mods.concat(key).join('+');
  }

  function validateShortcut(acc) {
    const raw = String(acc || '').trim();
    if (!raw) return '';
    const parts = raw.split('+').map((s) => s.trim()).filter(Boolean);
    if (parts.length < 2) return '';
    const key = parts.pop();
    if (!key) return '';
    const ordered = [];
    for (const m of ['Ctrl', 'Alt', 'Shift', 'Meta']) {
      if (parts.indexOf(m) !== -1) ordered.push(m);
    }
    if (ordered.indexOf('Ctrl') === -1 && ordered.indexOf('Alt') === -1 && ordered.indexOf('Meta') === -1) return '';
    if (ordered.length !== new Set(parts).size) return '';
    return ordered.concat(key).join('+');
  }

  function shortcutMatches(e, shortcut) {
    if (!shortcut) return false;
    const pressed = eventToShortcut(e);
    return !!pressed && pressed === shortcut;
  }

  // ---------------- 接口协议（providers.js） ----------------

  function activeProvider() {
    return Providers.get(settings.provider) || Providers.get(Providers.DEFAULT);
  }

  function normalizeProviderConfig(id, raw) {
    const p = Providers.get(id) || Providers.get(Providers.DEFAULT);
    const r = raw && typeof raw === 'object' ? raw : {};
    return {
      apiKey: typeof r.apiKey === 'string' ? r.apiKey : '',
      baseUrl: typeof r.baseUrl === 'string' && r.baseUrl.trim() ? r.baseUrl.trim() : p.defaultBaseUrl,
      model: typeof r.model === 'string' && r.model.trim() ? r.model.trim() : p.defaultModel,
    };
  }

  function initProviderSelect() {
    if (!ui.selectProvider) return;
    ui.selectProvider.textContent = '';
    for (const p of Providers.list) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.label;
      ui.selectProvider.appendChild(opt);
    }
  }

  function refreshProviderEndpoint() {
    if (!ui.endpointValue) return;
    const p = Providers.get(ui.selectProvider && ui.selectProvider.value) || Providers.get(Providers.DEFAULT);
    const base = (ui.inputBaseUrl && ui.inputBaseUrl.value.trim()) || p.defaultBaseUrl;
    ui.endpointValue.textContent = p.resolveUrl(base);
  }

  function fillProviderUi(providerId) {
    const p = Providers.get(providerId) || Providers.get(Providers.DEFAULT);
    if (ui.selectProvider && ui.selectProvider.value !== p.id) ui.selectProvider.value = p.id;
    if (ui.labelApiKey) {
      ui.labelApiKey.textContent = p.id === 'deepseek-anthropic' ? 'DeepSeek API Key' : 'API Key（' + p.label + '）';
    }
    if (ui.inputBaseUrl) ui.inputBaseUrl.placeholder = p.defaultBaseUrl;
    if (ui.inputModel) ui.inputModel.placeholder = p.defaultModel;
    if (ui.modelHint) ui.modelHint.textContent = '默认 ' + p.defaultModel + '，可手动填写其他模型名（以账号实际可用为准）。';
    if (ui.baseUrlHint) {
      ui.baseUrlHint.textContent = '建议填接口根地址（如 ' + p.defaultBaseUrl + '），会自动补全路径；也可填完整路径。';
    }
    refreshProviderEndpoint();
  }

  function syncEffortUi() {
    if (!ui.selectEffort) return;
    const p = activeProvider();
    ui.selectEffort.disabled = !p.supportsEffort;
    const wrap = ui.selectEffort.closest('.effort-pick');
    if (wrap) {
      wrap.title = p.supportsEffort
        ? '思考强度：越高思考越深，消耗的 token 也越多'
        : '当前接口协议不支持思考强度设置（仅 DeepSeek Anthropic 兼容协议支持）';
    }
  }

  // ---------------- 持久化加载 ----------------

  async function init() {
    try {
      const [savedState, savedSettings, savedMemory] = await Promise.all([
        chrome.storage.local.get(STORAGE_KEY),
        chrome.storage.local.get(SETTINGS_KEY),
        MemoryStore.load(),
      ]);
      memoryState = MemoryCore.normalizeState(savedMemory);

      const st = savedState[STORAGE_KEY];
      if (st && Array.isArray(st.conversations)) {
        store.conversations = st.conversations
          .filter((c) => c && typeof c.id === 'string' && Array.isArray(c.messages))
          .map((c) => ({
            id: c.id,
            title: typeof c.title === 'string' && c.title ? c.title : '新对话',
            messages: c.messages
              .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
              .map((m) => {
                const msg = {
                  role: m.role,
                  content: m.content,
                  ...(typeof m.thinking === 'string' && m.thinking ? { thinking: m.thinking } : {}),
                };
                if (m.role === 'assistant' && m.usage && typeof m.usage === 'object') {
                  const savedUsage = normalizeUsage(m.usage);
                  if (savedUsage) msg.usage = savedUsage;
                }
                if (m.role === 'user') {
                  if (Array.isArray(m.images)) {
                    const imgs = m.images
                      .filter((x) => typeof x === 'string' && /^data:image\//i.test(x))
                      .slice(0, MAX_PENDING_IMAGES);
                    if (imgs.length) msg.images = imgs;
                  }
                  if (
                    m.pageContext &&
                    typeof m.pageContext === 'object' &&
                    typeof m.pageContext.text === 'string' &&
                    m.pageContext.text
                  ) {
                    msg.pageContext = {
                      title: typeof m.pageContext.title === 'string' ? m.pageContext.title : '',
                      url: typeof m.pageContext.url === 'string' ? m.pageContext.url : '',
                      text: m.pageContext.text.slice(0, MAX_PAGE_CHARS),
                    };
                  }
                }
                return msg;
              })
              .filter((m) => m.role === 'user' || m.content || m.thinking),
            createdAt: Number(c.createdAt) || now(),
            updatedAt: Number(c.updatedAt) || now(),
          }));
        store.activeId = typeof st.activeId === 'string' ? st.activeId : null;
      }

      const se = savedSettings[SETTINGS_KEY];
      if (se && typeof se === 'object') {
        const maxTokens = Number(se.maxTokens);
        let shortcut = DEFAULT_SHORTCUT;
        if (typeof se.screenshotShortcut === 'string') {
          shortcut =
            se.screenshotShortcut === '' ? '' : validateShortcut(se.screenshotShortcut) || DEFAULT_SHORTCUT;
        }
        // 兼容旧版存储：旧版只有顶层 apiKey / model，没有 provider / providers / baseUrl
        const providerId = Providers.get(se.provider) ? se.provider : Providers.DEFAULT;
        const providers = {};
        if (se.providers && typeof se.providers === 'object') {
          for (const id of Providers.ids()) {
            if (se.providers[id] && typeof se.providers[id] === 'object') {
              providers[id] = normalizeProviderConfig(id, se.providers[id]);
            }
          }
        }
        const topCfg = normalizeProviderConfig(providerId, {
          apiKey: se.apiKey,
          baseUrl: se.baseUrl,
          model: se.model,
        });
        providers[providerId] = topCfg;
        settings = {
          provider: providerId,
          providers,
          apiKey: topCfg.apiKey,
          baseUrl: topCfg.baseUrl,
          model: topCfg.model,
          maxTokens:
            Number.isFinite(maxTokens) && maxTokens > 0
              ? Math.max(256, Math.min(32768, Math.floor(maxTokens)))
              : DEFAULT_MAX_TOKENS,
          pageContext: se.pageContext === true,
          screenshotShortcut: shortcut,
          reasoningEffort: EFFORTS.includes(se.reasoningEffort) ? se.reasoningEffort : DEFAULT_EFFORT,
        };
      }
    } catch (err) {
      console.error('读取本地存储失败', err);
    }

    if (!store.conversations.length) {
      const conv = makeConversation();
      store.conversations.push(conv);
      store.activeId = conv.id;
    }
    if (!store.conversations.some((c) => c.id === store.activeId)) {
      store.activeId = store.conversations[0].id;
    }

    initProviderSelect();
    ui.selectEffort.value = settings.reasoningEffort;
    bindEvents();
    MemoryUI.init({
      getState: () => memoryState,
      setState: (next) => {
        memoryState = next;
        saveMemorySoon();
        updateMemoryUi();
      },
      toast: showToast,
      confirm: (text) => window.confirm(text),
    });
    renderAll();
    updateMemoryUi();
    autoGrow();
  }

  // ---------------- 渲染 ----------------

  function updateComposerUi() {
    if (streaming) {
      ui.btnSend.classList.add('stop');
      ui.btnSend.disabled = false;
      ui.btnSend.title = '停止生成';
      ui.btnSend.setAttribute('aria-label', '停止生成');
      ui.sendIcon.hidden = true;
      ui.stopIcon.hidden = false;
    } else {
      ui.btnSend.classList.remove('stop');
      ui.btnSend.title = '发送';
      ui.btnSend.setAttribute('aria-label', '发送');
      ui.sendIcon.hidden = false;
      ui.stopIcon.hidden = true;
      ui.btnSend.disabled = !hasPendingInput();
    }
  }

  function hasPendingInput() {
    return ui.input.value.trim().length > 0 || pendingImages.length > 0 || !!pendingContext;
  }

  function updateContextUi() {
    const on = !!settings.pageContext;
    ui.btnPageToggle.classList.toggle('active', on);
    ui.btnPageToggle.setAttribute('aria-pressed', on ? 'true' : 'false');
    ui.pageToggleState.textContent = on ? '开' : '关';
    const sc = settings.screenshotShortcut || '';
    ui.shortcutLabel.textContent = sc || '未设置';
    ui.btnScreenshot.title = sc ? '截取左侧当前网页画面（快捷键：' + sc + '）' : '截取左侧当前网页画面（未设置快捷键）';
  }

  function attachmentTitle(text) {
    const s = String(text || '');
    return s.length > 26 ? s.slice(0, 26) + '…' : s;
  }

  function renderAttachments() {
    if (!ui.attachments) return;
    ui.attachments.textContent = '';
    const hasAny = !!pendingContext || pendingImages.length > 0;
    ui.attachments.hidden = !hasAny;
    if (!hasAny) return;

    if (pendingContext) {
      const chip = document.createElement('div');
      chip.className = 'attach-chip';
      const label = document.createElement('span');
      label.className = 'attach-chip-label';
      label.textContent = '页面：' + attachmentTitle(pendingContext.title || pendingContext.url || '当前网页');
      label.title = (pendingContext.title || '') + (pendingContext.url ? '\n' + pendingContext.url : '');
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'attach-remove';
      rm.title = '移除页面上下文';
      rm.setAttribute('aria-label', '移除页面上下文');
      rm.textContent = '×';
      rm.addEventListener('click', () => {
        pendingContext = null;
        renderAttachments();
        updateComposerUi();
      });
      chip.appendChild(label);
      chip.appendChild(rm);
      ui.attachments.appendChild(chip);
    }

    pendingImages.forEach((dataUrl, idx) => {
      const thumb = document.createElement('div');
      thumb.className = 'attach-thumb';
      const img = document.createElement('img');
      img.src = dataUrl;
      img.alt = '待发送截图';
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'attach-remove';
      rm.title = '移除截图';
      rm.setAttribute('aria-label', '移除截图');
      rm.textContent = '×';
      rm.addEventListener('click', () => {
        pendingImages.splice(idx, 1);
        renderAttachments();
        updateComposerUi();
      });
      thumb.appendChild(img);
      thumb.appendChild(rm);
      ui.attachments.appendChild(thumb);
    });
  }

  function renderAll() {
    ui.modelBadge.textContent = settings.model;
    renderMessages();
    renderHistoryList();
    renderAttachments();
    updateContextUi();
    syncEffortUi();
    updateCacheUi();
    updateComposerUi();
  }

  // ---------------- token 用量与缓存命中 ----------------

  const USAGE_FIELDS = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'];

  /**
   * 合并服务端 usage（Anthropic 字段名，保持 snake_case 便于直接持久化）。
   * 以最新收到的字段为准；没给的字段沿用上一次的值。没有任何数字字段时返回 prev（可能为 null）。
   */
  function normalizeUsage(raw, prev) {
    if (!raw || typeof raw !== 'object') return prev || null;
    const out = prev
      ? { ...prev }
      : { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 };
    let touched = false;
    for (const key of USAGE_FIELDS) {
      const v = raw[key];
      if (typeof v === 'number' && Number.isFinite(v)) {
        out[key] = v;
        touched = true;
      }
    }
    return touched ? out : prev || null;
  }

  function cacheHitRate(usage) {
    if (!usage) return null;
    const hit = Number(usage.cache_read_input_tokens) || 0;
    const total =
      (Number(usage.input_tokens) || 0) +
      hit +
      (Number(usage.cache_creation_input_tokens) || 0);
    if (!(total > 0)) return null;
    return Math.round((hit / total) * 100);
  }

  function updateCacheUi() {
    if (!ui.cacheBar || !ui.cacheText) return;
    let usage = null;
    if (streaming && streamingMsg && streamingMsg.usage) {
      usage = streamingMsg.usage;
    } else {
      const conv = activeConversation();
      for (let i = conv.messages.length - 1; i >= 0; i--) {
        const m = conv.messages[i];
        if (m && m.role === 'assistant' && m.usage) {
          usage = m.usage;
          break;
        }
      }
    }
    const rate = cacheHitRate(usage);
    ui.cacheText.textContent = rate === null ? '缓存命中 —' : '缓存命中 ' + rate + '%';
    if (usage && rate !== null) {
      const input =
        (Number(usage.input_tokens) || 0) +
        (Number(usage.cache_read_input_tokens) || 0) +
        (Number(usage.cache_creation_input_tokens) || 0);
      ui.cacheBar.title =
        '最近一次回复：输入 ' + input + ' tokens（缓存命中 ' + (Number(usage.cache_read_input_tokens) || 0) +
        '），输出 ' + (Number(usage.output_tokens) || 0) + ' tokens';
    } else {
      ui.cacheBar.title = '最近一次回复的输入 token 缓存命中情况（服务端返回 usage 后显示）';
    }
  }

  // 思考内容逐行淡入：每行一个块级 span，延迟由 animationDelay 控制
  function syncThinkingLines(el, text, stagger) {
    const lines = String(text || '').split('\n');
    const existing = el.children;
    for (let i = 0; i < lines.length; i++) {
      let line = existing[i];
      if (!line) {
        line = document.createElement('span');
        line.className = 'think-line think-line-in';
        line.style.animationDelay =
          (stagger ? Math.min(i, THINK_LINE_MAX_STAGGER) * THINK_LINE_STAGGER_MS : 0) + 'ms';
        el.appendChild(line);
      }
      if (line.textContent !== lines[i]) line.textContent = lines[i];
    }
    while (existing.length > lines.length) {
      el.removeChild(existing[existing.length - 1]);
    }
  }

  function replayThinkingAnimation(el) {
    const lines = Array.from(el.children);
    if (!lines.length) return;
    for (const line of lines) {
      line.classList.remove('think-line-in');
      line.style.animationDelay = '';
    }
    void el.offsetWidth; // 强制重排，让动画可以重播
    lines.forEach((line, i) => {
      line.style.animationDelay = Math.min(i, THINK_LINE_MAX_STAGGER) * THINK_LINE_STAGGER_MS + 'ms';
      line.classList.add('think-line-in');
    });
  }

  function renderMessages() {
    const conv = activeConversation();
    ui.messages.textContent = '';
    streamRefs = null;
    ui.emptyState.hidden = conv.messages.length > 0;

    for (const msg of conv.messages) {
      if (msg.role === 'user') {
        const wrap = document.createElement('div');
        wrap.className = 'msg user';
        const bubble = document.createElement('div');
        bubble.className = 'bubble';
        if (msg.pageContext && (msg.pageContext.title || msg.pageContext.url)) {
          const chip = document.createElement('div');
          chip.className = 'page-chip';
          chip.textContent = '📄 ' + (msg.pageContext.title || msg.pageContext.url);
          chip.title = msg.pageContext.url || '';
          bubble.appendChild(chip);
        }
        if (Array.isArray(msg.images) && msg.images.length) {
          const gal = document.createElement('div');
          gal.className = 'msg-images';
          for (const src of msg.images) {
            const img = document.createElement('img');
            img.className = 'msg-image';
            img.src = src;
            img.alt = '截图';
            gal.appendChild(img);
          }
          bubble.appendChild(gal);
        }
        if (msg.content) {
          const txt = document.createElement('div');
          txt.className = 'user-text';
          txt.textContent = msg.content;
          bubble.appendChild(txt);
          const actions = document.createElement('div');
          actions.className = 'msg-actions';
          const remember = document.createElement('button');
          remember.type = 'button';
          remember.className = 'msg-action';
          remember.textContent = '记住';
          remember.title = '把这条消息记进本地记忆';
          remember.addEventListener('click', () => rememberMessage(msg));
          actions.appendChild(remember);
          bubble.appendChild(actions);
        }
        wrap.appendChild(bubble);
        ui.messages.appendChild(wrap);
        continue;
      }

      const wrap = document.createElement('div');
      wrap.className = 'msg assistant';
      const bubble = document.createElement('div');
      bubble.className = 'bubble';

      const isLive = streaming && msg === streamingMsg;
      let thinkingEl = null;

      if (msg.thinking) {
        const details = document.createElement('details');
        details.className = 'thinking';
        if (isLive) details.open = true;
        const summary = document.createElement('summary');
        summary.textContent = '思考过程';
        thinkingEl = document.createElement('div');
        thinkingEl.className = 'thinking-body';
        syncThinkingLines(thinkingEl, msg.thinking, true);
        details.appendChild(summary);
        details.appendChild(thinkingEl);
        details.addEventListener('toggle', () => {
          if (details.open) replayThinkingAnimation(thinkingEl);
        });
        bubble.appendChild(details);
      }

      const contentEl = document.createElement('div');
      contentEl.className = 'content';
      contentEl.textContent = msg.content;
      bubble.appendChild(contentEl);

      if (isLive) {
        bubble.classList.add('streaming');
        const dots = document.createElement('div');
        dots.className = 'typing-dots';
        dots.setAttribute('aria-hidden', 'true');
        for (let i = 0; i < 3; i++) dots.appendChild(document.createElement('i'));
        bubble.appendChild(dots);
        streamRefs = { contentEl, thinkingEl, thinkingLast: msg.thinking || '' };
      }

      if (!isLive && msg.content) {
        const actions = document.createElement('div');
        actions.className = 'msg-actions';
        const remember = document.createElement('button');
        remember.type = 'button';
        remember.className = 'msg-action';
        remember.textContent = '记住';
        remember.title = '把这条回复记进本地记忆';
        remember.addEventListener('click', () => rememberMessage(msg));
        actions.appendChild(remember);
        bubble.appendChild(actions);
      }

      wrap.appendChild(bubble);
      ui.messages.appendChild(wrap);
    }
  }

  function updateStreamingDom(msg) {
    if (!streaming || msg !== streamingMsg) return;
    if (msg.thinking && !streamRefs?.thinkingEl) {
      // 首次收到思考内容，重建一次以显示折叠区
      renderMessages();
      return;
    }
    if (!streamRefs) return;
    if (streamRefs.contentEl.textContent !== msg.content) {
      streamRefs.contentEl.textContent = msg.content;
    }
    if (streamRefs.thinkingEl && streamRefs.thinkingLast !== msg.thinking) {
      syncThinkingLines(streamRefs.thinkingEl, msg.thinking, false);
      streamRefs.thinkingLast = msg.thinking;
    }
    scrollToBottom(false);
  }

  function renderHistoryList() {
    ui.historyList.textContent = '';
    const sorted = [...store.conversations].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    if (!sorted.length) {
      const empty = document.createElement('div');
      empty.className = 'history-empty';
      empty.textContent = '暂无历史会话';
      ui.historyList.appendChild(empty);
      return;
    }

    for (const conv of sorted) {
      const item = document.createElement('div');
      item.className = 'history-item' + (conv.id === store.activeId ? ' active' : '');
      item.setAttribute('role', 'button');
      item.tabIndex = 0;

      const info = document.createElement('div');
      info.className = 'history-info';
      const title = document.createElement('div');
      title.className = 'history-title';
      title.textContent = conv.title || '新对话';
      const count = conv.messages.filter((m) => m.role === 'user').length;
      const meta = document.createElement('div');
      meta.className = 'history-meta';
      meta.textContent = formatTime(conv.updatedAt || conv.createdAt) + ' · ' + count + ' 条消息';
      info.appendChild(title);
      info.appendChild(meta);

      const del = document.createElement('button');
      del.className = 'history-del';
      del.type = 'button';
      del.title = '删除会话';
      del.setAttribute('aria-label', '删除会话');
      del.innerHTML =
        '<svg viewBox="0 0 24 24"><path d="M4 7h16"/><path d="M9 7V5h6v2"/><path d="M6 7l1 13h10l1-13"/></svg>';
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        deleteConversation(conv.id);
      });

      item.addEventListener('click', () => setActive(conv.id));
      item.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          setActive(conv.id);
        }
      });

      item.appendChild(info);
      item.appendChild(del);
      ui.historyList.appendChild(item);
    }
  }

  function scrollToBottom(force) {
    if (force || stickToBottom) {
      ui.chatScroll.scrollTop = ui.chatScroll.scrollHeight;
    }
  }

  function autoGrow() {
    ui.input.style.height = 'auto';
    ui.input.style.height = Math.min(ui.input.scrollHeight, 160) + 'px';
  }

  function appendErrorBubble(text) {
    const wrap = document.createElement('div');
    wrap.className = 'msg error';
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.textContent = text;
    wrap.appendChild(bubble);
    ui.messages.appendChild(wrap);
    ui.emptyState.hidden = true;
    ui.chatScroll.scrollTop = ui.chatScroll.scrollHeight;
  }

  // ---------------- 会话操作 ----------------

  function stopStreaming() {
    if (abortController) {
      try {
        abortController.abort();
      } catch (_) {
        // 忽略
      }
    }
  }

  function newConversation() {
    stopStreaming();
    const conv = makeConversation();
    store.conversations.unshift(conv);
    trimConversations();
    store.activeId = conv.id;
    renderAll();
    saveNow();
    showNotice('');
    ui.input.focus();
  }

  function setActive(id) {
    if (id === store.activeId) {
      closeHistory();
      return;
    }
    stopStreaming();
    store.activeId = id;
    closeHistory();
    showNotice('');
    stickToBottom = true;
    renderAll();
    saveNow();
    requestAnimationFrame(() => scrollToBottom(true));
  }

  function deleteConversation(id) {
    const conv = store.conversations.find((c) => c.id === id);
    if (!conv) return;
    if (!window.confirm('删除会话「' + (conv.title || '新对话') + '」？此操作不可恢复。')) return;
    if (streaming && streamingConv && streamingConv.id === id) stopStreaming();

    store.conversations = store.conversations.filter((c) => c.id !== id);
    if (!store.conversations.length) {
      const fresh = makeConversation();
      store.conversations.push(fresh);
      store.activeId = fresh.id;
    } else if (store.activeId === id) {
      const sorted = [...store.conversations].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      store.activeId = sorted[0].id;
    }
    renderAll();
    saveNow();
  }

  function clearCurrent() {
    const conv = activeConversation();
    if (!conv.messages.length) {
      showToast('当前会话已是空的');
      return;
    }
    if (!window.confirm('清空当前会话的全部消息？')) return;
    if (streaming && streamingConv === conv) stopStreaming();
    conv.messages = [];
    conv.title = '新对话';
    conv.updatedAt = now();
    showNotice('');
    renderAll();
    saveNow();
    showToast('已清空当前会话');
  }

  // ---------------- 设置 / 抽屉 ----------------

  function openSettings() {
    providerDrafts = {};
    providerFormId = settings.provider;
    if (ui.selectProvider) ui.selectProvider.value = settings.provider;
    ui.inputApiKey.value = settings.apiKey;
    if (ui.inputBaseUrl) ui.inputBaseUrl.value = settings.baseUrl || activeProvider().defaultBaseUrl;
    ui.inputModel.value = settings.model;
    ui.inputShortcut.value = settings.screenshotShortcut || '';
    shortcutRecording = false;
    ui.inputShortcut.classList.remove('recording');
    ui.inputApiKey.type = 'password';
    ui.btnToggleKey.textContent = '显示';
    fillProviderUi(settings.provider);
    ui.settingsOverlay.hidden = false;
    setTimeout(() => ui.inputApiKey.focus(), 30);
  }

  function closeSettings() {
    shortcutRecording = false;
    ui.inputShortcut.classList.remove('recording');
    providerDrafts = {};
    providerFormId = null;
    ui.settingsOverlay.hidden = true;
  }

  function persistSettings() {
    try {
      const pending = chrome.storage.local.set({ [SETTINGS_KEY]: settings });
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch (_) {
      // 忽略存储错误
    }
  }

  function saveSettingsFromUI() {
    const providerId =
      ui.selectProvider && Providers.get(ui.selectProvider.value) ? ui.selectProvider.value : settings.provider;
    const provider = Providers.get(providerId) || Providers.get(Providers.DEFAULT);
    const apiKey = ui.inputApiKey.value.trim();
    const baseUrl = (ui.inputBaseUrl && ui.inputBaseUrl.value.trim()) || provider.defaultBaseUrl;
    const model = ui.inputModel.value.trim() || provider.defaultModel;
    const rawShortcut = ui.inputShortcut.value.trim();
    const screenshotShortcut = rawShortcut === '' ? '' : validateShortcut(rawShortcut) || DEFAULT_SHORTCUT;
    // 把切换协议时暂存的草稿（未保存的输入）一起并入各协议的配置
    const providers = { ...(settings.providers || {}) };
    for (const id of Object.keys(providerDrafts)) {
      if (Providers.get(id)) providers[id] = normalizeProviderConfig(id, providerDrafts[id]);
    }
    providers[providerId] = { apiKey, baseUrl, model };
    settings = { ...settings, provider: providerId, providers, apiKey, baseUrl, model, screenshotShortcut };
    persistSettings();
    ui.modelBadge.textContent = model;
    syncEffortUi();
    updateContextUi();
    closeSettings();
    showToast(apiKey ? '设置已保存' : '已保存（API Key 为空）');
  }

  // 设置弹窗里切换接口协议：把当前表单暂存到旧协议的草稿，再载入新协议的草稿/已保存配置/默认值。
  // 点「保存」之前不会改动正在生效的 settings.provider。
  function onProviderSelectChange() {
    const nextId = ui.selectProvider.value;
    const nextProvider = Providers.get(nextId);
    if (!nextProvider) {
      fillProviderUi(providerFormId || settings.provider);
      return;
    }
    const prevId = providerFormId || settings.provider;
    const prevProvider = Providers.get(prevId);
    if (prevProvider && prevProvider.id !== nextId) {
      providerDrafts[prevId] = {
        apiKey: ui.inputApiKey.value.trim(),
        baseUrl: (ui.inputBaseUrl && ui.inputBaseUrl.value.trim()) || prevProvider.defaultBaseUrl,
        model: ui.inputModel.value.trim() || prevProvider.defaultModel,
      };
    }
    const recalled = providerDrafts[nextId] || (settings.providers && settings.providers[nextId]) || null;
    const cfg = normalizeProviderConfig(nextId, recalled || {});
    ui.inputApiKey.value = cfg.apiKey;
    if (ui.inputBaseUrl) ui.inputBaseUrl.value = cfg.baseUrl;
    ui.inputModel.value = cfg.model || nextProvider.defaultModel;
    providerFormId = nextId;
    fillProviderUi(nextId);
  }

  function openHistory() {
    renderHistoryList();
    ui.historyOverlay.hidden = false;
  }

  function closeHistory() {
    ui.historyOverlay.hidden = true;
  }

  // ---------------- 网页上下文与截图 ----------------

  function isReadableUrl(url) {
    return /^https?:\/\//i.test(String(url || ''));
  }

  async function getActiveTabInfo() {
    if (!chrome.tabs || typeof chrome.tabs.query !== 'function') throw new Error('当前浏览器不支持读取标签页');
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs && tabs[0] ? tabs[0] : null;
  }

  async function readCurrentPage() {
    const tab = await getActiveTabInfo();
    if (!tab || tab.id == null) throw new Error('没有找到当前标签页');
    if (!isReadableUrl(tab.url)) throw new Error('当前页面不支持读取（仅限浏览器中的 http/https 网页）');
    let results;
    try {
      results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: extractPageContent,
      });
    } catch (err) {
      throw new Error('读取页面失败：' + (err && err.message ? err.message : String(err)));
    }
    const data = results && results[0] && results[0].result;
    if (!data || typeof data.text !== 'string') throw new Error('读取页面失败：没有取到页面正文');
    return {
      title: String(data.title || tab.title || ''),
      url: String(data.url || tab.url || ''),
      text: data.text.slice(0, MAX_PAGE_CHARS),
    };
  }

  // 注意：该函数会被序列化后注入目标网页执行，不能引用外部变量
  function extractPageContent() {
    const main = document.querySelector('article') || document.querySelector('main') || document.body;
    let text = main ? main.innerText || '' : '';
    text = text
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return { title: document.title || '', url: location.href, text: text };
  }

  function compressImage(dataUrl, maxDim, quality) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          const w0 = img.naturalWidth || img.width || 1;
          const h0 = img.naturalHeight || img.height || 1;
          const scale = Math.min(1, maxDim / Math.max(w0, h0));
          const w = Math.max(1, Math.round(w0 * scale));
          const h = Math.max(1, Math.round(h0 * scale));
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', quality));
        } catch (_) {
          resolve(dataUrl);
        }
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    });
  }

  async function captureScreenshot() {
    if (capturing) return;
    if (pendingImages.length >= MAX_PENDING_IMAGES) {
      showToast('最多附带 ' + MAX_PENDING_IMAGES + ' 张截图');
      return;
    }
    capturing = true;
    try {
      const tab = await getActiveTabInfo();
      if (!tab || tab.id == null) throw new Error('没有找到当前标签页');
      if (!isReadableUrl(tab.url)) throw new Error('当前页面不支持截图（仅限浏览器中的 http/https 网页）');
      const raw = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 80 });
      if (!raw) throw new Error('没有取到画面');
      const compressed = await compressImage(raw, MAX_IMAGE_DIM, IMAGE_QUALITY);
      pendingImages.push(compressed);
      renderAttachments();
      updateComposerUi();
      showToast('已截取当前页面，输入问题后发送');
      ui.input.focus();
    } catch (err) {
      showToast('截图失败：' + (err && err.message ? err.message : String(err)));
    } finally {
      capturing = false;
    }
  }

  async function readPageOnce() {
    if (readingPage) return;
    readingPage = true;
    ui.btnReadOnce.disabled = true;
    try {
      const ctx = await readCurrentPage();
      pendingContext = ctx;
      renderAttachments();
      updateComposerUi();
      showToast('已读取当前页面（' + ctx.text.length + ' 字），输入问题后发送');
      ui.input.focus();
    } catch (err) {
      showToast((err && err.message) || '读取页面失败');
    } finally {
      readingPage = false;
      ui.btnReadOnce.disabled = false;
    }
  }

  function togglePageContext() {
    settings = { ...settings, pageContext: !settings.pageContext };
    persistSettings();
    updateContextUi();
    showToast(settings.pageContext ? '已开启：每条消息自动附带当前网页内容' : '已关闭自动读取网页');
  }

  // ---------------- 记忆 ----------------

  function saveMemorySoon() {
    clearTimeout(memorySaveTimer);
    memorySaveTimer = setTimeout(() => {
      memorySaveTimer = null;
      MemoryStore.save(memoryState).catch((err) => console.warn('[记忆] 保存失败', err));
    }, 300);
  }

  function flushMemorySave() {
    if (memorySaveTimer) clearTimeout(memorySaveTimer);
    memorySaveTimer = null;
    MemoryStore.save(memoryState).catch((err) => console.warn('[记忆] 保存失败', err));
  }

  function updateMemoryUi() {
    const el = ui.memoryHint;
    if (!el) return;
    const counts = MemoryCore.counts(memoryState);
    const injecting = memoryState.enabled !== false && memoryState.inject !== false;
    const parts = [];
    if (injecting) parts.push('记忆注入中 · ' + counts.active + ' 条');
    if (counts.pending > 0) parts.push('候选 ' + counts.pending);
    if (!parts.length) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.hidden = false;
    el.textContent = parts.join(' · ');
    el.title = '打开记忆面板';
  }

  function openMemoryPanel() {
    closeSettings();
    closeHistory();
    MemoryUI.open();
  }

  function rememberMessage(msg) {
    const text = String(msg && msg.content ? msg.content : '').trim();
    if (!text) {
      showToast('这条消息没有可记录的文字');
      return;
    }
    const conv = activeConversation();
    const res = MemoryCore.addEntry(memoryState, {
      type: 'note',
      text,
      source: '对话 · ' + (conv.title || '未命名'),
      tags: [],
    });
    if (!res.entry) {
      showToast('记忆写入失败');
      return;
    }
    memoryState = res.state;
    saveMemorySoon();
    updateMemoryUi();
    MemoryUI.refresh();
    showToast(res.replaced ? '已更新相近的记忆' : '已记入记忆（类型：笔记）');
  }

  async function maybeAutoSummary(conv) {
    if (!memoryState.autoSummary || !settings.apiKey) return;
    const every = Math.max(1, Number(memoryState.summaryEveryTurns) || 4);
    const turns = Number(memoryState.stats.turnCount) || 0;
    if (!turns || turns % every !== 0) return;
    const prompt = MemoryCore.buildSummaryPrompt(conv.messages);
    if (!prompt) return;
    try {
      const provider = activeProvider();
      const req = provider.buildRequest({
        apiKey: settings.apiKey,
        baseUrl: settings.baseUrl,
        model: settings.model || provider.defaultModel,
        maxTokens: 512,
        system: prompt.system,
        messages: [{ role: 'user', content: prompt.user }],
        stream: false,
      });
      const resp = await fetch(req.url, {
        method: 'POST',
        headers: req.headers,
        body: JSON.stringify(req.body),
      });
      if (!resp.ok) return;
      const data = await resp.json();
      const text = provider.extractTextFromResponse(data);
      if (!text) return;
      const res = MemoryCore.addEntry(memoryState, {
        type: 'diary',
        text,
        source: '自动摘要 · ' + (conv.title || '未命名'),
        tags: ['摘要'],
      });
      if (!res.entry) return;
      memoryState = res.state;
      memoryState.stats.lastSummaryAt = Date.now();
      saveMemorySoon();
      updateMemoryUi();
      MemoryUI.refresh();
      showToast('已自动生成一段对话摘要');
    } catch (err) {
      console.warn('[记忆] 自动摘要失败', err);
    }
  }

  // ---------------- 聊天与流式 ----------------

  /**
   * 把一条 SSE JSON 事件交给当前协议适配器归一化成统一事件，再落到消息上。
   * 返回错误信息（没有错误返回 null）。usage 用 Anthropic 风格字段，normalizeUsage 负责合并。
   */
  function handleProviderEvent(provider, evt, msg) {
    let errorMessage = null;
    const events = provider.parseEvent(evt);
    for (const e of events) {
      if (!e) continue;
      if (e.kind === 'error') {
        errorMessage = e.message || '接口返回错误';
      } else if (e.kind === 'text' && typeof e.text === 'string') {
        msg.content += e.text;
      } else if (e.kind === 'thinking' && typeof e.text === 'string') {
        msg.thinking += e.text;
      } else if (e.kind === 'usage' && e.usage) {
        msg.usage = normalizeUsage(e.usage, msg.usage);
        updateCacheUi();
      }
    }
    return errorMessage;
  }

  async function sendMessage() {
    if (streaming || sending) return;
    const typedText = ui.input.value.trim();
    const manualContext = pendingContext;
    const hasImages = pendingImages.length > 0;
    if (!typedText && !manualContext && !hasImages) return;
    if (!settings.apiKey) {
      showToast('请先在设置中填写 API Key');
      openSettings();
      return;
    }

    sending = true;
    try {
      const text = typedText || (manualContext ? '请总结这个页面的主要内容。' : '');
      const images = pendingImages.slice();
      let pageContext = manualContext;
      if (!pageContext && settings.pageContext) {
        try {
          pageContext = await readCurrentPage();
        } catch (err) {
          showToast((err && err.message) || '读取页面失败');
          pageContext = null;
        }
      }

      const conv = activeConversation();
      const hasUserMessage = conv.messages.some((m) => m.role === 'user');
      const userMsg = { role: 'user', content: text };
      if (pageContext) userMsg.pageContext = pageContext;
      if (images.length) userMsg.images = images;
      conv.messages.push(userMsg);
      if (!hasUserMessage) conv.title = titleFromText(text || '截图提问');
      conv.updatedAt = now();

      if (memoryState.enabled !== false && memoryState.autoCandidates !== false && text) {
        const scanned = MemoryCore.scanCandidates(text);
        if (scanned.length) {
          const memRes = MemoryCore.addCandidates(memoryState, scanned, { source: conv.title || '对话' });
          if (memRes.added > 0) {
            memoryState = memRes.state;
            saveMemorySoon();
            updateMemoryUi();
            showToast('记下 ' + memRes.added + ' 条记忆候选，可在记忆面板里确认');
          }
        }
      }

      const assistantMsg = { role: 'assistant', content: '', thinking: '' };
      conv.messages.push(assistantMsg);

      ui.input.value = '';
      autoGrow();
      pendingImages = [];
      pendingContext = null;
      stickToBottom = true;
      showNotice('');
      renderAll();
      scrollToBottom(true);
      scheduleSave();

      await streamChat(conv, assistantMsg);
    } finally {
      sending = false;
    }
  }

  /** 把当轮动态记忆作为附加文本块接到最后一条 user 消息末尾（只影响本次请求，不写回历史）。 */
  function attachDynamicContext(apiMessages, text) {
    if (!Array.isArray(apiMessages) || !text) return;
    let target = null;
    for (let i = apiMessages.length - 1; i >= 0; i--) {
      if (apiMessages[i] && apiMessages[i].role === 'user') {
        target = apiMessages[i];
        break;
      }
    }
    if (!target) return;
    let blocks;
    if (typeof target.content === 'string') {
      blocks = target.content ? [{ type: 'text', text: target.content }] : [];
    } else if (Array.isArray(target.content)) {
      blocks = target.content.slice();
    } else {
      blocks = [];
    }
    blocks.push({ type: 'text', text });
    target.content = blocks;
  }

  async function streamChat(conv, assistantMsg) {
    streaming = true;
    streamingMsg = assistantMsg;
    streamingConv = conv;
    abortController = new AbortController();

    updateComposerUi();
    renderMessages();
    scrollToBottom(false);

    let errorText = '';

    try {
      const historyMessages = conv.messages
        .filter((m) => {
          if (m === assistantMsg) return false;
          if (typeof m.content !== 'string') return false;
          if (m.content.trim()) return true;
          if (m.role !== 'user') return false;
          return (
            (Array.isArray(m.images) && m.images.length > 0) ||
            !!(m.pageContext && typeof m.pageContext.text === 'string' && m.pageContext.text.trim())
          );
        })
        .map((m) => ContentBuilder.toApiMessage(m))
        .filter((m) => m);

      // 缓存友好：system 只放稳定卡片；会变的【当前状态】/【相关记忆】附加到当轮用户消息末尾，且不写回历史
      let stableSystem = '';
      try {
        const stableCard = MemoryCore.buildStableCard(memoryState);
        if (stableCard) stableSystem = stableCard;
        const lastUser = [...conv.messages].reverse().find((m) => m && m.role === 'user');
        const dynamicContext = MemoryCore.buildDynamicContext(memoryState, {
          query: lastUser && typeof lastUser.content === 'string' ? lastUser.content : '',
          isFirstTurn: conv.messages.filter((m) => m && m.role === 'user').length <= 1,
        });
        if (dynamicContext) attachDynamicContext(historyMessages, dynamicContext);
      } catch (err) {
        console.warn('[记忆] 注入失败', err);
      }
      memoryState.stats.turnCount = (Number(memoryState.stats.turnCount) || 0) + 1;
      saveMemorySoon();

      const provider = activeProvider();
      const effort = EFFORTS.includes(settings.reasoningEffort) ? settings.reasoningEffort : DEFAULT_EFFORT;
      const req = provider.buildRequest({
        apiKey: settings.apiKey,
        baseUrl: settings.baseUrl,
        model: settings.model || provider.defaultModel,
        messages: historyMessages,
        system: stableSystem || undefined,
        maxTokens: settings.maxTokens || DEFAULT_MAX_TOKENS,
        effort: provider.supportsEffort ? effort : undefined,
        stream: true,
      });

      const resp = await fetch(req.url, {
        method: 'POST',
        headers: req.headers,
        body: JSON.stringify(req.body),
        signal: abortController.signal,
      });

      if (!resp.ok) {
        let detail = '';
        try {
          const raw = await resp.text();
          detail = extractErrorMessage(raw) || raw;
        } catch (_) {
          // 读取响应体失败
        }
        let text = '请求失败（HTTP ' + resp.status + '）';
        if (resp.status === 401 || resp.status === 403) text += '，请检查 API Key';
        if (detail) text += '：' + detail.slice(0, 300);
        throw new Error(text);
      }

      if (!resp.body) throw new Error('当前环境不支持流式响应');

      const reader = resp.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let apiError = null;

      const parser = createSseParser((evt) => {
        if (evt.type === '__done__') return;
        const eventError = handleProviderEvent(provider, evt, assistantMsg);
        if (eventError) apiError = new Error(eventError);
      });

      let lastSave = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;

        parser.feed(decoder.decode(value, { stream: true }));
        if (apiError) {
          try {
            await reader.cancel();
          } catch (_) {
            // 忽略
          }
          break;
        }

        updateStreamingDom(assistantMsg);

        const ts = now();
        if (ts - lastSave > 600) {
          lastSave = ts;
          saveNow();
        }
      }

      parser.feed(decoder.decode());
      parser.flush();
      if (apiError) throw apiError;
    } catch (err) {
      if (err && err.name === 'AbortError') {
        // 用户手动停止：保留已生成的内容
      } else {
        let message = err && err.message ? err.message : String(err);
        if (!/^请求失败/.test(message)) {
          message = '请求失败：' + message;
          if (/fetch/i.test(message)) message += '，请检查网络连接后重试';
        }
        errorText = message;
      }
    } finally {
      const idx = conv.messages.indexOf(assistantMsg);
      if (idx !== -1 && !assistantMsg.content && !assistantMsg.thinking) {
        conv.messages.splice(idx, 1);
      }
      streaming = false;
      streamingMsg = null;
      streamingConv = null;
      abortController = null;
      conv.updatedAt = now();
      renderMessages();
      updateComposerUi();
      saveNow();
      if (errorText) appendErrorBubble(errorText);
      if (!errorText && assistantMsg.content) maybeAutoSummary(conv);
    }
  }

  // ---------------- 事件绑定 ----------------

  function bindEvents() {
    ui.btnNew.addEventListener('click', newConversation);
    ui.btnHistory.addEventListener('click', openHistory);
    ui.btnClear.addEventListener('click', clearCurrent);
    ui.btnSettings.addEventListener('click', openSettings);
    ui.btnMemory.addEventListener('click', openMemoryPanel);
    ui.memoryHint.addEventListener('click', openMemoryPanel);
    ui.btnPageToggle.addEventListener('click', togglePageContext);
    ui.btnReadOnce.addEventListener('click', readPageOnce);
    ui.btnScreenshot.addEventListener('click', captureScreenshot);
    ui.selectEffort.addEventListener('change', () => {
      const effort = EFFORTS.includes(ui.selectEffort.value) ? ui.selectEffort.value : DEFAULT_EFFORT;
      settings = { ...settings, reasoningEffort: effort };
      persistSettings();
    });

    ui.btnSend.addEventListener('click', () => {
      if (streaming) stopStreaming();
      else sendMessage();
    });

    ui.input.addEventListener('input', () => {
      autoGrow();
      updateComposerUi();
    });

    ui.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        if (!streaming) sendMessage();
      }
    });

    ui.chatScroll.addEventListener('scroll', () => {
      const el = ui.chatScroll;
      stickToBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    });

    ui.historyOverlay.addEventListener('click', (e) => {
      if (e.target === ui.historyOverlay) closeHistory();
    });
    ui.btnCloseHistory.addEventListener('click', closeHistory);

    ui.settingsOverlay.addEventListener('click', (e) => {
      if (e.target === ui.settingsOverlay) closeSettings();
    });
    ui.btnCloseSettings.addEventListener('click', closeSettings);

    ui.btnToggleKey.addEventListener('click', () => {
      const show = ui.inputApiKey.type === 'password';
      ui.inputApiKey.type = show ? 'text' : 'password';
      ui.btnToggleKey.textContent = show ? '隐藏' : '显示';
    });

    ui.btnSaveSettings.addEventListener('click', saveSettingsFromUI);
    if (ui.selectProvider) ui.selectProvider.addEventListener('change', onProviderSelectChange);
    if (ui.inputBaseUrl) ui.inputBaseUrl.addEventListener('input', refreshProviderEndpoint);

    ui.inputShortcut.addEventListener('focus', () => {
      shortcutRecording = true;
      ui.inputShortcut.classList.add('recording');
    });
    ui.inputShortcut.addEventListener('blur', () => {
      shortcutRecording = false;
      ui.inputShortcut.classList.remove('recording');
    });
    ui.inputShortcut.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        ui.inputShortcut.blur();
        return;
      }
      if ((e.key === 'Backspace' || e.key === 'Delete') && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
        ui.inputShortcut.value = '';
        return;
      }
      const acc = eventToShortcut(e);
      if (!acc) {
        if (!isModifierKey(e.key)) showToast('快捷键需包含 Ctrl / Alt / Meta 之一，并搭配字母或功能键');
        return;
      }
      ui.inputShortcut.value = acc;
      ui.inputShortcut.blur();
    });
    ui.btnResetShortcut.addEventListener('click', () => {
      ui.inputShortcut.value = DEFAULT_SHORTCUT;
      showToast('已填入默认快捷键，点击保存后生效');
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (!ui.settingsOverlay.hidden) closeSettings();
        else if (!ui.historyOverlay.hidden) closeHistory();
        else if (MemoryUI.isOpen()) MemoryUI.close();
        return;
      }
      if (e.repeat) return;
      if (!ui.settingsOverlay.hidden || !ui.historyOverlay.hidden || MemoryUI.isOpen()) return;
      if (shortcutRecording) return;
      if (shortcutMatches(e, settings.screenshotShortcut)) {
        e.preventDefault();
        captureScreenshot();
      }
    });

    window.addEventListener('pagehide', () => {
      stopStreaming();
      saveNow();
      flushMemorySave();
    });
  }

  init();
})();
