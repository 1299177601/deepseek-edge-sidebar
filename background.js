// background.js — MV3 Service Worker
// 职责：
//   1) 点击工具栏图标时打开侧边栏（action.onClicked → sidePanel.open，同时授予当前标签页 activeTab）；
//   2) 电台实时翻译：创建/关闭 offscreen 文档、转发启动/停止命令、维护捕获状态与标签页生命周期。

// ---------- 主侧栏：点击工具栏图标打开侧边栏 ----------
// 不用 setPanelBehavior({openPanelOnActionClick:true}) 的隐式自动打开：显式在 onClicked 里打开侧栏，
// 点击图标既会打开（或聚焦）侧栏，又把 activeTab 授予当前标签页——tabCapture 需要这个授权。
function disableAutoPanelOnActionClick() {
  try {
    const result = chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch (_) {
    // 旧版 Chromium 不支持该行为设置时忽略
  }
}
disableAutoPanelOnActionClick();

chrome.action.onClicked.addListener((tab) => {
  try {
    const result = chrome.sidePanel.open({ windowId: tab.windowId });
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch (_) {
    /* ignore */
  }
});

// ---------- 电台实时翻译 ----------
const OFFSCREEN_PATH = 'radio-offscreen.html';

const DEFAULT_STATE = {
  status: 'idle', // idle | starting | capturing | error
  tabId: null,
  tabTitle: null,
  error: null,
  startedAt: null
};

let creatingOffscreen = null;

// 串行化所有捕获控制操作（开始 / 停止 / 错误收尾 / 标签页关闭），
// 避免“停止后立刻开始”时 stop 的收尾把刚创建好的 offscreen 关掉、状态互相覆盖。
let controlChain = Promise.resolve();
function enqueueControl(task) {
  const run = controlChain.then(task, task);
  controlChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 单向广播：读取 lastError，避免“无人接收”时在控制台刷错误。
function broadcast(msg) {
  try {
    chrome.runtime.sendMessage(msg, () => {
      void chrome.runtime.lastError;
    });
  } catch (e) {
    /* ignore */
  }
}

async function readState() {
  try {
    const { captureState } = await chrome.storage.session.get('captureState');
    if (captureState && typeof captureState === 'object') {
      return { ...DEFAULT_STATE, ...captureState };
    }
  } catch (e) {
    /* ignore */
  }
  return { ...DEFAULT_STATE };
}

async function writeState(patch) {
  const prev = await readState();
  const next = { ...prev, ...patch };
  try {
    await chrome.storage.session.set({ captureState: next });
  } catch (e) {
    /* ignore */
  }
  broadcast({ type: 'radio:capture-state', state: next });
  return next;
}

async function offscreenExists() {
  try {
    if (chrome.offscreen && typeof chrome.offscreen.hasDocument === 'function') {
      return await chrome.offscreen.hasDocument();
    }
  } catch (e) {
    /* ignore */
  }
  return false;
}

async function closeOffscreenQuietly() {
  try {
    if (await offscreenExists()) {
      await chrome.offscreen.closeDocument();
    }
  } catch (e) {
    /* ignore */
  }
}

async function ensureOffscreen() {
  if (await offscreenExists()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_PATH,
        reasons: ['USER_MEDIA'],
        justification:
          'Capture tab audio, replay it locally, run Web Audio VAD + MediaRecorder, and call the configured Whisper / DeepSeek APIs.'
      })
      .catch((err) => {
        // 并发创建或已存在时忽略；其它错误继续抛出。
        const message = String((err && err.message) || err);
        if (!/single offscreen|already exists|Only a single offscreen/i.test(message)) {
          throw err;
        }
      })
      .finally(() => {
        creatingOffscreen = null;
      });
  }
  await creatingOffscreen;
}

// 向 offscreen 发送需要确认的消息。offscreen 刚创建时脚本可能还没注册好监听器，因此带重试。
async function sendToOffscreen(payload, { attempts = 25, delayMs = 120 } = {}) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await chrome.runtime.sendMessage(payload);
      if (res && res.ok) return res;
      if (res && res.ok === false) {
        throw new Error(res.error || '离屏文档处理失败');
      }
      lastErr = new Error('离屏文档未返回有效结果（offscreen 页面可能加载失败，或没有注册消息监听器）');
    } catch (err) {
      lastErr = err;
      const message = String((err && err.message) || err);
      const isConnectionError =
        /Receiving end does not exist|Could not establish connection|message port closed/i.test(message);
      if (!isConnectionError) throw err;
    }
    await sleep(delayMs);
  }
  throw lastErr || new Error('无法连接离屏文档');
}

async function startCapture({ streamId: providedStreamId, tabId, tabTitle, config: configOverride }) {
  await writeState({
    status: 'starting',
    tabId: tabId ?? null,
    tabTitle: tabTitle || null,
    error: null,
    startedAt: null
  });

  // Chrome / Edge 116+ 的官方做法：在 service worker 里取 streamId，再交给 offscreen 文档消费。
  // activeTab 权限由用户点击工具栏图标时授予，因此要求用户先在目标标签页点击扩展图标。
  let streamId = providedStreamId || null;
  if (!streamId && Number.isInteger(tabId)) {
    try {
      streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    } catch (err) {
      const message =
        '无法捕获目标标签页：' +
        ((err && err.message) || String(err)) +
        '。请先关闭本侧栏，在要翻译的标签页点工具栏上的扩展图标（图标不在工具栏时：点地址栏旁的「扩展」拼图菜单 → DeepSeek Edge Sidebar）重新打开本侧栏；这一步会授予当前标签页 activeTab，然后直接点「开始监听」。也请确认页面正在播放声音；浏览器需为 Chrome / Edge 116 及以上。';
      await writeState({ status: 'error', error: message, tabId: null, tabTitle: null, startedAt: null });
      return;
    }
  }
  if (!streamId) {
    await writeState({ status: 'error', error: '未获取到有效的标签页音频流 ID，请重试。', tabId: null, tabTitle: null, startedAt: null });
    return;
  }

  try {
    await ensureOffscreen();
    // 把侧栏当前表单里的配置一并传给离屏文档（camelCase 原样），
    // 这样即使 offscreen 里的 storage 读取有什么异常，翻译也能用上用户刚填的 Key / URL。
    const res = await sendToOffscreen({ type: 'radio:offscreen-start', streamId, config: configOverride });
    if (!res || !res.ok) throw new Error((res && res.error) || '离屏文档启动失败');
    await writeState({
      status: 'capturing',
      tabId: tabId ?? null,
      tabTitle: tabTitle || null,
      error: null,
      startedAt: Date.now()
    });
  } catch (err) {
    const message = String((err && err.message) || err);
    await closeOffscreenQuietly();
    await writeState({ status: 'error', error: message, tabId: null, tabTitle: null, startedAt: null });
  }
}

async function stopCapture(reason = 'user') {
  // 告诉 offscreen 清理（停止录音、中止请求、释放音频流），失败则直接关闭文档。
  await sendToOffscreen({ type: 'radio:offscreen-stop', reason }, { attempts: 2, delayMs: 80 }).catch(() => {});
  await closeOffscreenQuietly();
  await writeState({ status: 'idle', tabId: null, tabTitle: null, error: null, startedAt: null });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'radio:start-capture') {
    enqueueControl(async () => {
      const cur = await readState();
      // 已在启动 / 捕获中：忽略重复的启动请求，避免两次 getUserMedia 互相替换。
      if (cur.status === 'starting' || cur.status === 'capturing') return;
      await startCapture(msg);
    }).catch((err) =>
      writeState({
        status: 'error',
        error: String((err && err.message) || err),
        tabId: null,
        tabTitle: null,
        startedAt: null
      })
    );
    try {
      sendResponse({ ok: true });
    } catch (e) {
      /* ignore */
    }
    return;
  }

  if (msg.type === 'radio:stop-capture') {
    enqueueControl(() => stopCapture('user')).catch(() => {});
    try {
      sendResponse({ ok: true });
    } catch (e) {
      /* ignore */
    }
    return;
  }

  if (msg.type === 'radio:ensure-offscreen') {
    // 侧栏「测试连接」前先确保离屏文档存在（未监听时 offscreen 默认不存在）。只创建，不启动捕获。
    enqueueControl(() => ensureOffscreen())
      .then(() => {
        try {
          sendResponse({ ok: true });
        } catch (e) {
          /* ignore */
        }
      })
      .catch((err) => {
        try {
          sendResponse({ ok: false, error: String((err && err.message) || err) });
        } catch (e) {
          /* ignore */
        }
      });
    return true;
  }

  if (msg.type === 'radio:offscreen-state') {
    // 捕获过程中意外结束（标签页关闭/刷新、音频流结束、MediaRecorder 出错）
    if (msg.status === 'error') {
      const error = msg.error || '捕获意外结束';
      enqueueControl(async () => {
        await closeOffscreenQuietly();
        await writeState({ status: 'error', error, tabId: null, tabTitle: null, startedAt: null });
      })
        .catch(() => {});
    }
    return;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  enqueueControl(async () => {
    const state = await readState();
    if (state.tabId === tabId && (state.status === 'capturing' || state.status === 'starting')) {
      await stopCapture('tab-closed');
    }
  }).catch(() => {});
});

chrome.runtime.onInstalled.addListener(() => {
  // 每次安装 / 更新后重置状态，避免残留“捕获中”。
  writeState({ ...DEFAULT_STATE }).catch(() => {});
  disableAutoPanelOnActionClick();
});
