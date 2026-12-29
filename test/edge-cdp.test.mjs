// 可选端到端冒烟测试：用本机 Edge 无头模式加载扩展，并通过 CDP 操作 sidepanel 页面。
// 运行：node test/edge-cdp.test.mjs [调试端口]
// 说明：若 Edge 版本禁用了 --load-extension 命令行开关，会报“未能加载扩展”，此时请手动在 edge://extensions 加载。
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.resolve(__dirname, '..');
const port = Number(process.argv[2] || 9333);
const EDGE =
  process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'edge-ai-sidebar-test-'));
const child = spawn(
  EDGE,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${profile}`,
    `--load-extension=${extDir}`,
    `--disable-extensions-except=${extDir}`,
    `--remote-debugging-port=${port}`,
    'about:blank',
  ],
  { stdio: 'ignore' }
);

async function getJson(p, opts) {
  const res = await fetch(`http://127.0.0.1:${port}${p}`, opts);
  return res.json();
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 0;
    const pending = new Map();
    ws.addEventListener('open', () => resolve({ send, close: () => ws.close() }));
    ws.addEventListener('error', () => reject(new Error('WebSocket 连接失败')));
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
      }
    });
    function send(method, params = {}) {
      const id = ++nextId;
      return new Promise((res, rej) => {
        pending.set(id, { res, rej });
        ws.send(JSON.stringify({ id, method, params }));
      });
    }
  });
}

// 生成一段在页面里执行的脚本：装上同步回放的 mock fetch（无延迟，便于后台标签页下测试）
function makeMockFetchInstall(chunks) {
  return `(() => {
    window.__calls = [];
    window.fetch = async (url, opts) => {
      window.__calls.push({
        url: String(url),
        method: opts && opts.method,
        headers: opts && opts.headers,
        body: opts && opts.body ? JSON.parse(opts.body) : null
      });
      const enc = new TextEncoder();
      const list = ${JSON.stringify(chunks)};
      const stream = new ReadableStream({
        start(controller) {
          for (const c of list) controller.enqueue(enc.encode(c));
          controller.close();
        }
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    return true;
  })()`;
}

function sseEvents(reply, thinking) {
  const list = [];
  list.push('event: message_start\ndata: {"type":"message_start"}\n\n');
  let idx = 0;
  if (thinking) {
    list.push(
      `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: idx, content_block: { type: 'thinking', thinking: '' } })}\n\n`
    );
    list.push(
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: idx, delta: { type: 'thinking_delta', thinking } })}\n\n`
    );
    idx++;
  }
  list.push(
    `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: idx, content_block: { type: 'text', text: '' } })}\n\n`
  );
  list.push(
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: reply } })}\n\n`
  );
  list.push('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  return list;
}

let pageCdp = null;
let pageServer = null;
let exitCode = 1;

try {
  // 等待扩展 service worker 出现，通过 manifest 名称识别本扩展的 id
  // （Edge 自带组件扩展也可能有 background.js 的 service worker，不能只按 URL 猜）
  let extId = null;
  let swTarget = null;
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    try {
      const list = await getJson('/json/list');
      const candidates = list.filter(
        (t) => t.url && t.url.startsWith('chrome-extension://') && t.url.endsWith('/background.js')
      );
      for (const sw of candidates) {
        let cdp = null;
        try {
          cdp = await connect(sw.webSocketDebuggerUrl);
          const r = await cdp.send('Runtime.evaluate', {
            expression: 'chrome.runtime.getManifest().name',
            returnByValue: true,
          });
          if (r && r.result && r.result.value === 'DeepSeek Edge Sidebar') {
            extId = new URL(sw.url).host;
            swTarget = sw;
            break;
          }
        } catch (_) {
          // 该 target 可能已关闭，忽略
        } finally {
          if (cdp) cdp.close();
        }
      }
      if (extId) break;
    } catch (_) {
      // Edge 还没起来
    }
    await sleep(400);
  }
  if (!extId) throw new Error('未能加载扩展（当前 Edge 版本可能禁用了 --load-extension）');
  console.log('扩展已加载，id =', extId, 'target =', swTarget.url);

  const pageUrl = `chrome-extension://${extId}/sidepanel.html`;
  // 通过浏览器级 CDP 新建 target 打开页面（/json/new 直接打开 chrome-extension:// 在 Edge 下会 404）
  const version = await getJson('/json/version');
  const browserCdp = await connect(version.webSocketDebuggerUrl);
  const created = await browserCdp.send('Target.createTarget', { url: pageUrl });
  if (!created || !created.targetId) {
    throw new Error('创建侧边栏页面失败');
  }

  let pageTarget = null;
  for (let i = 0; i < 60; i++) {
    const list = await getJson('/json/list');
    pageTarget = list.find((t) => t.type === 'page' && t.url === pageUrl);
    if (pageTarget) break;
    await sleep(200);
  }
  if (!pageTarget) throw new Error('未能找到侧边栏页面 target');
  pageCdp = await connect(pageTarget.webSocketDebuggerUrl);

  async function evalJs(expression) {
    const r = await pageCdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) {
      throw new Error(
        '页面内异常: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)
      );
    }
    return r.result.value;
  }

  // 等页面脚本初始化完成
  let ready = false;
  for (let i = 0; i < 40; i++) {
    ready = await evalJs(`document.readyState === 'complete' && !!document.getElementById('btnSend') && !!document.getElementById('emptyState')`);
    if (ready) break;
    await sleep(150);
  }
  if (!ready) {
    const diag = await evalJs(`({ href: location.href, readyState: document.readyState, html: (document.body ? document.body.innerHTML : '').slice(0, 400) })`);
    throw new Error('侧边栏页面未就绪: ' + JSON.stringify(diag));
  }

  // 1. 初始界面
  const initial = await evalJs(`({
    title: document.title,
    emptyVisible: !document.getElementById('emptyState').hidden,
    sendDisabled: document.getElementById('btnSend').disabled,
    hasParser: typeof createSseParser,
    modelBadge: document.getElementById('modelBadge').textContent
  })`);
  assert.equal(initial.title, 'DeepSeek Edge Sidebar');
  assert.equal(initial.emptyVisible, true);
  assert.equal(initial.sendDisabled, true);
  assert.equal(initial.hasParser, 'function');
  assert.equal(initial.modelBadge, 'deepseek-v4.1-flash');
  console.log('PASS 初始界面');

  // 2. 设置保存到 chrome.storage.local
  const saved = await evalJs(`(async () => {
    document.getElementById('btnSettings').click();
    const key = document.getElementById('inputApiKey');
    const model = document.getElementById('inputModel');
    key.value = 'sk-test-123';
    model.value = 'deepseek-v4.1-flash';
    document.getElementById('btnSaveSettings').click();
    const got = await chrome.storage.local.get('geekSidebarSettings');
    return {
      settings: got.geekSidebarSettings,
      overlayHidden: document.getElementById('settingsOverlay').hidden
    };
  })()`);
  assert.equal(saved.settings.apiKey, 'sk-test-123');
  assert.equal(saved.settings.model, 'deepseek-v4.1-flash');
  assert.equal(saved.overlayHidden, true);
  console.log('PASS 设置保存');

  // 3. 用 mock fetch 驱动一次完整的 SSE 流式对话
  const started = await evalJs(`(() => {
    window.__calls = [];
    window.fetch = async (url, opts) => {
      window.__calls.push({
        url: String(url),
        method: opts && opts.method,
        headers: opts && opts.headers,
        body: opts && opts.body ? JSON.parse(opts.body) : null
      });
      const enc = new TextEncoder();
      const chunks = [
        'event: message_start\\ndata: {"type":"message_start"}\\n\\n',
        'event: content_block_start\\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\\n\\n',
        'event: content_block_delta\\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}\\n\\n',
        'event: content_block_delta\\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"，世界！"}}\\n\\n',
        'event: message_stop\\ndata: {"type":"message_stop"}\\n\\n'
      ];
      const stream = new ReadableStream({
        async start(controller) {
          for (const c of chunks) {
            controller.enqueue(enc.encode(c));
            await new Promise((r) => setTimeout(r, 25));
          }
          controller.close();
        }
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const input = document.getElementById('input');
    input.value = '测试一下流式输出';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('btnSend').click();
    return document.getElementById('btnSend').classList.contains('stop');
  })()`);
  assert.equal(started, true, '发送后应进入生成状态');

  await sleep(800);

  const afterStream = await evalJs(`(() => {
    const msgs = [...document.querySelectorAll('#messages .msg')].map((m) => ({
      cls: m.className,
      text: (m.querySelector('.user-text') || m.querySelector('.content') || m).textContent
    }));
    const call = window.__calls[0];
    return {
      msgs,
      call,
      streaming: document.getElementById('btnSend').classList.contains('stop'),
      sendDisabled: document.getElementById('btnSend').disabled
    };
  })()`);
  assert.equal(afterStream.msgs.length, 2);
  assert.equal(afterStream.msgs[0].text, '测试一下流式输出');
  assert.equal(afterStream.msgs[1].text, '你好，世界！');
  assert.equal(afterStream.streaming, false);
  assert.equal(afterStream.sendDisabled, true);
  assert.equal(afterStream.call.url, 'https://api.deepseek.com/anthropic/v1/messages');
  assert.equal(afterStream.call.method, 'POST');
  assert.equal(afterStream.call.headers['x-api-key'], 'sk-test-123');
  assert.equal(afterStream.call.headers['anthropic-version'], '2023-06-01');
  assert.equal(afterStream.call.body.model, 'deepseek-v4.1-flash');
  assert.equal(afterStream.call.body.stream, true);
  assert.equal(afterStream.call.body.messages[0].content, '测试一下流式输出');
  console.log('PASS 流式对话与请求头');

  // 4. 历史已落盘
  const stored = await evalJs(`(async () => {
    const s = await chrome.storage.local.get('geekSidebarState');
    const st = s.geekSidebarState;
    const conv = st.conversations.find((c) => c.id === st.activeId);
    return { count: st.conversations.length, title: conv.title, roles: conv.messages.map((m) => m.role), assistant: conv.messages[1].content };
  })()`);
  assert.equal(stored.count, 1);
  assert.equal(stored.title, '测试一下流式输出');
  assert.deepEqual(stored.roles, ['user', 'assistant']);
  assert.equal(stored.assistant, '你好，世界！');
  console.log('PASS 会话历史落盘');

  // 5. 新建会话 + 历史抽屉切换
  await evalJs(`document.getElementById('btnNew').click()`);
  await sleep(120);
  const newState = await evalJs(`(() => ({
    msgs: document.querySelectorAll('#messages .msg').length,
    emptyVisible: !document.getElementById('emptyState').hidden,
    convoCount: document.querySelectorAll('#historyList .history-item').length
  }))()`);
  assert.equal(newState.msgs, 0);
  assert.equal(newState.emptyVisible, true);
  assert.equal(newState.convoCount, 2);

  await evalJs(`document.getElementById('btnHistory').click()`);
  await sleep(100);
  const drawer = await evalJs(`(() => ({
    items: document.querySelectorAll('#historyList .history-item').length,
    visible: !document.getElementById('historyOverlay').hidden,
    titles: [...document.querySelectorAll('#historyList .history-title')].map((e) => e.textContent)
  }))()`);
  assert.equal(drawer.visible, true);
  assert.equal(drawer.items, 2);
  assert.ok(drawer.titles.includes('新对话'));
  assert.ok(drawer.titles.includes('测试一下流式输出'));

  // 切回旧会话
  await evalJs(`(() => {
    const items = [...document.querySelectorAll('#historyList .history-item')];
    const target = items.find((el) => el.textContent.includes('测试一下流式输出'));
    target.click();
  })()`);
  await sleep(150);
  const switched = await evalJs(`(() => ({
    msgs: document.querySelectorAll('#messages .msg').length,
    overlayHidden: document.getElementById('historyOverlay').hidden,
    second: (document.querySelectorAll('#messages .msg')[1]?.querySelector('.content') || {}).textContent || ''
  }))()`);
  assert.equal(switched.msgs, 2);
  assert.equal(switched.overlayHidden, true);
  assert.equal(switched.second, '你好，世界！');
  console.log('PASS 新建会话与历史切换');

  // 6. 清空当前会话
  await evalJs(`(() => {
    window.confirm = () => true;
    document.getElementById('btnClear').click();
  })()`);
  await sleep(120);
  const cleared = await evalJs(`(async () => {
    const s = await chrome.storage.local.get('geekSidebarState');
    const st = s.geekSidebarState;
    const conv = st.conversations.find((c) => c.id === st.activeId);
    return { msgs: document.querySelectorAll('#messages .msg').length, storedMsgs: conv.messages.length, title: conv.title };
  })()`);
  assert.equal(cleared.msgs, 0);
  assert.equal(cleared.storedMsgs, 0);
  assert.equal(cleared.title, '新对话');
  console.log('PASS 清空会话');

  // 7. 错误路径：HTTP 401 展示错误且不留占位消息
  await evalJs(`(() => {
    window.fetch = async () => new Response(
      JSON.stringify({ error: { message: 'invalid api key' } }),
      { status: 401, headers: { 'content-type': 'application/json' } }
    );
    const input = document.getElementById('input');
    input.value = '错误测试';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('btnSend').click();
  })()`);
  await sleep(500);
  const errState = await evalJs(`(async () => {
    const err = document.querySelector('#messages .msg.error');
    const s = await chrome.storage.local.get('geekSidebarState');
    const st = s.geekSidebarState;
    const conv = st.conversations.find((c) => c.id === st.activeId);
    return {
      errorText: err ? err.textContent : null,
      storedRoles: conv.messages.map((m) => m.role)
    };
  })()`);
  assert.ok(errState.errorText && errState.errorText.includes('HTTP 401'), '应显示 HTTP 401 错误');
  assert.ok(errState.errorText.includes('invalid api key'), '应包含接口错误信息');
  assert.deepEqual(errState.storedRoles, ['user']);
  console.log('PASS 错误提示与占位清理');

  // ---------------- 新增功能：网页联动、截图快捷键、思考逐行动画 ----------------

  // 起一个本地测试网页，并切到它作为活动标签页（供扩展读取/截图）
  pageServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      '<!doctype html><html><head><meta charset="utf-8"><title>测试网页 · 示例文章</title></head>' +
        '<body><article><h1>示例文章标题</h1>' +
        '<p>这是示例网页的正文内容，用于验证侧边栏能否读取左侧页面。</p>' +
        '<p>第二段：Edge 侧边栏扩展。</p></article></body></html>'
    );
  });
  await new Promise((resolve) => pageServer.listen(0, '127.0.0.1', resolve));
  const articleUrl = `http://127.0.0.1:${pageServer.address().port}/article.html`;
  const articleCreated = await browserCdp.send('Target.createTarget', { url: articleUrl });
  await browserCdp.send('Target.activateTarget', { targetId: articleCreated.targetId });
  let articleTarget = null;
  for (let i = 0; i < 40; i++) {
    const list = await getJson('/json/list');
    articleTarget = list.find((t) => t.type === 'page' && t.url.startsWith(articleUrl));
    if (articleTarget) break;
    await sleep(150);
  }
  if (!articleTarget) throw new Error('本地测试网页未打开');
  await sleep(600);

  // 8. 新增控件与默认值
  const controls = await evalJs(`({
    pageOn: document.getElementById('btnPageToggle').getAttribute('aria-pressed'),
    pageState: document.getElementById('pageToggleState').textContent,
    hasReadOnce: !!document.getElementById('btnReadOnce'),
    hasShot: !!document.getElementById('btnScreenshot'),
    shortcutLabel: document.getElementById('shortcutLabel').textContent,
    attachmentsHidden: document.getElementById('attachments').hidden
  })`);
  assert.equal(controls.pageOn, 'false');
  assert.equal(controls.pageState, '关');
  assert.equal(controls.hasReadOnce, true);
  assert.equal(controls.hasShot, true);
  assert.equal(controls.shortcutLabel, 'Ctrl+Shift+Y');
  assert.equal(controls.attachmentsHidden, true);
  console.log('PASS 页面与截图控件');

  // 9. 页面自动读取开关持久化
  const toggled = await evalJs(`(async () => {
    const btn = document.getElementById('btnPageToggle');
    btn.click();
    const on = { pressed: btn.getAttribute('aria-pressed'), state: document.getElementById('pageToggleState').textContent };
    const storedOn = (await chrome.storage.local.get('geekSidebarSettings')).geekSidebarSettings.pageContext;
    btn.click();
    const off = { pressed: btn.getAttribute('aria-pressed'), state: document.getElementById('pageToggleState').textContent };
    const storedOff = (await chrome.storage.local.get('geekSidebarSettings')).geekSidebarSettings.pageContext;
    return { on, storedOn, off, storedOff };
  })()`);
  assert.equal(toggled.on.pressed, 'true');
  assert.equal(toggled.on.state, '开');
  assert.equal(toggled.storedOn, true);
  assert.equal(toggled.off.pressed, 'false');
  assert.equal(toggled.off.state, '关');
  assert.equal(toggled.storedOff, false);
  console.log('PASS 页面读取开关');

  // 10. 手动读取一次当前页面 -> 发送时附带网页上下文
  await evalJs(`document.getElementById('btnNew').click()`);
  await sleep(150);
  await evalJs(`document.getElementById('btnReadOnce').click()`);
  await sleep(900);
  const readState = await evalJs(`({
    hidden: document.getElementById('attachments').hidden,
    chip: (document.querySelector('#attachments .attach-chip-label') || {}).textContent || '',
    sendDisabled: document.getElementById('btnSend').disabled,
    toast: document.getElementById('toast').textContent
  })`);
  assert.equal(readState.hidden, false, '应显示页面附件，toast=' + readState.toast);
  assert.ok(readState.chip.includes('测试网页'), '应显示已读取页面标题，实际: ' + readState.chip);
  assert.equal(readState.sendDisabled, false, '读取页面后发送按钮应可用');

  await evalJs(
    makeMockFetchInstall(sseEvents('这是对网页的回答。')) + `;
    (() => {
      const input = document.getElementById('input');
      input.value = '页面里讲了什么';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btnSend').click();
    })()`
  );
  await sleep(600);
  const pageReq = await evalJs(`(() => {
    const call = window.__calls[0];
    const last = call.body.messages[call.body.messages.length - 1];
    return {
      last,
      chipText: (document.querySelector('.msg.user .page-chip') || {}).textContent || '',
      attachmentsHidden: document.getElementById('attachments').hidden,
      streaming: document.getElementById('btnSend').classList.contains('stop'),
      replyText: (document.querySelector('.msg.assistant .content') || {}).textContent || '',
      errors: [...document.querySelectorAll('.msg.error')].map((e) => e.textContent).join(' | '),
      bubbleHtml: (document.querySelector('.msg.assistant .bubble') || {}).innerHTML || ''
    };
  })()`);
  assert.equal(pageReq.last.role, 'user');
  assert.ok(Array.isArray(pageReq.last.content), '带网页上下文的消息应是 content blocks');
  const pageTextBlock = pageReq.last.content.find((b) => b.type === 'text');
  assert.ok(pageTextBlock && pageTextBlock.text.includes('这是示例网页的正文内容'), '请求应包含网页正文');
  assert.ok(pageTextBlock.text.includes('页面里讲了什么'));
  assert.ok(pageReq.chipText.includes('测试网页'), '用户气泡应显示页面来源');
  assert.equal(pageReq.attachmentsHidden, true, '发送后附件应清空');
  assert.equal(pageReq.streaming, false);
  assert.equal(pageReq.replyText, '这是对网页的回答。', '诊断: ' + JSON.stringify({ errors: pageReq.errors, bubbleHtml: pageReq.bubbleHtml }));
  console.log('PASS 手动读取页面并随消息发送');

  // 11. 自定义截图快捷键（录制 Ctrl+K）并触发截图
  await evalJs(`document.getElementById('btnSettings').click()`);
  await sleep(120);
  const recorded = await evalJs(`(() => {
    const inp = document.getElementById('inputShortcut');
    inp.focus();
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
    const val = inp.value;
    document.getElementById('btnSaveSettings').click();
    return val;
  })()`);
  assert.equal(recorded, 'Ctrl+K');
  await sleep(100);
  const shortcutSaved = await evalJs(
    `chrome.storage.local.get('geekSidebarSettings').then((g) => g.geekSidebarSettings.screenshotShortcut)`
  );
  assert.equal(shortcutSaved, 'Ctrl+K');
  const labelNow = await evalJs(`document.getElementById('shortcutLabel').textContent`);
  assert.equal(labelNow, 'Ctrl+K');

  const keyEv = await evalJs(`(() => {
    const ev = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true });
    document.dispatchEvent(ev);
    return { prevented: ev.defaultPrevented };
  })()`);
  assert.equal(keyEv.prevented, true, '快捷键应被识别并拦截');
  await sleep(1000);
  const afterShot = await evalJs(`(() => {
    const img = document.querySelector('#attachments .attach-thumb img');
    return {
      hasThumb: !!img,
      srcPrefix: img ? img.src.slice(0, 30) : '',
      thumbCount: document.querySelectorAll('#attachments .attach-thumb').length,
      toast: document.getElementById('toast').textContent
    };
  })()`);
  assert.equal(afterShot.hasThumb, true, '应生成截图附件，toast=' + afterShot.toast);
  assert.ok(afterShot.srcPrefix.startsWith('data:image/jpeg'), '截图应被压缩为 JPEG，实际前缀: ' + afterShot.srcPrefix);
  console.log('PASS 自定义快捷键并截图');

  // 12. 发送带截图的消息 -> image block
  await evalJs(
    makeMockFetchInstall(sseEvents('这是一张网页截图。')) + `;
    (() => {
      const input = document.getElementById('input');
      input.value = '图里有什么';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btnSend').click();
    })()`
  );
  await sleep(600);
  const imgReq = await evalJs(`(() => {
    const call = window.__calls[0];
    const last = call.body.messages[call.body.messages.length - 1];
    return {
      last,
      msgImages: document.querySelectorAll('.msg.user .msg-image').length,
      attachmentsHidden: document.getElementById('attachments').hidden,
      replyText: [...document.querySelectorAll('.msg.assistant .content')].pop().textContent
    };
  })()`);
  const imageBlock = (imgReq.last.content || []).find((b) => b.type === 'image');
  assert.ok(imageBlock, '请求应包含 image block');
  assert.equal(imageBlock.source.type, 'base64');
  assert.equal(imageBlock.source.media_type, 'image/jpeg');
  assert.ok(imageBlock.source.data.length > 100, 'image block 应带真实图片数据');
  assert.equal(imgReq.msgImages, 1, '用户消息应显示截图缩略图');
  assert.equal(imgReq.attachmentsHidden, true);
  assert.equal(imgReq.replyText, '这是一张网页截图。');
  console.log('PASS 截图作为图片消息发送');

  // 13. 自动读取网页内容开关：开启后发送自动附带当前页面
  await evalJs(`document.getElementById('btnPageToggle').click()`);
  await sleep(80);
  await evalJs(
    makeMockFetchInstall(sseEvents('已结合当前网页回答。')) + `;
    (() => {
      const input = document.getElementById('input');
      input.value = '自动读取测试';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btnSend').click();
    })()`
  );
  await sleep(700);
  const autoReq = await evalJs(`(() => {
    const call = window.__calls[0];
    const last = call.body.messages[call.body.messages.length - 1];
    const pressed = document.getElementById('btnPageToggle').getAttribute('aria-pressed');
    document.getElementById('btnPageToggle').click();
    return { last, pressed };
  })()`);
  assert.equal(autoReq.pressed, 'true');
  assert.ok(Array.isArray(autoReq.last.content), '自动读取时消息应是 content blocks');
  const autoText = autoReq.last.content.find((b) => b.type === 'text');
  assert.ok(autoText && autoText.text.includes('这是示例网页的正文内容'));
  assert.ok(autoText.text.includes('自动读取测试'));
  await sleep(60);
  const pressedAfter = await evalJs(`document.getElementById('btnPageToggle').getAttribute('aria-pressed')`);
  assert.equal(pressedAfter, 'false', '自动读取关闭后应为关');
  console.log('PASS 自动读取页面内容');

  // 14. 思考内容逐行渲染与展开重播动画
  await evalJs(`document.getElementById('btnNew').click()`);
  await sleep(150);
  const thinkingText = '第一步：理解问题\n第二步：分析网页内容\n第三步：给出结论';
  await evalJs(
    makeMockFetchInstall(sseEvents('结论如下。', thinkingText)) + `;
    (() => {
      const input = document.getElementById('input');
      input.value = '请分析';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btnSend').click();
    })()`
  );
  await sleep(700);
  const thinkState = await evalJs(`(() => {
    const details = document.querySelector('.msg.assistant .thinking');
    const lines = [...document.querySelectorAll('.msg.assistant .thinking .think-line')].map((el) => ({
      text: el.textContent,
      cls: el.className,
      delay: el.style.animationDelay
    }));
    return {
      hasDetails: !!details,
      open: details ? details.open : null,
      lines,
      reply: (document.querySelector('.msg.assistant .content') || {}).textContent || ''
    };
  })()`);
  assert.equal(thinkState.hasDetails, true, '应渲染思考过程折叠区');
  assert.deepEqual(
    thinkState.lines.map((l) => l.text),
    ['第一步：理解问题', '第二步：分析网页内容', '第三步：给出结论']
  );
  assert.ok(thinkState.lines.every((l) => l.cls.includes('think-line-in')), '每行应带动画类');
  assert.equal(thinkState.lines[0].delay, '0ms');
  assert.equal(thinkState.lines[1].delay, '35ms');
  assert.equal(thinkState.lines[2].delay, '70ms');
  assert.equal(thinkState.open, false, '回答结束后思考区应收起');
  assert.equal(thinkState.reply, '结论如下。');

  const expanded = await evalJs(`(async () => {
    const details = document.querySelector('.msg.assistant .thinking');
    details.open = true;
    await new Promise((r) => setTimeout(r, 60));
    const line = details.querySelector('.think-line');
    const anims = line.getAnimations ? line.getAnimations() : [];
    return {
      open: details.open,
      animations: anims.length,
      animName: anims[0] ? anims[0].animationName : '',
      delay: line.style.animationDelay
    };
  })()`);
  assert.equal(expanded.open, true);
  assert.equal(expanded.animations >= 1, true, '展开后应重播逐行动画（getAnimations 为空）');
  assert.equal(expanded.animName, 'think-line-in');
  assert.equal(expanded.delay, '0ms');
  console.log('PASS 思考内容逐行淡入与展开重播');

  // 15. 思考强度档位与请求参数
  await evalJs(`document.getElementById('btnNew').click()`);
  await sleep(120);
  const effortUi = await evalJs(`({
    options: [...document.getElementById('selectEffort').options].map((o) => o.value),
    value: document.getElementById('selectEffort').value
  })`);
  assert.deepEqual(effortUi.options, ['off', 'low', 'high', 'max']);
  assert.equal(effortUi.value, 'high');

  await evalJs(`(() => {
    const s = document.getElementById('selectEffort');
    s.value = 'low';
    s.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(80);
  const effortStored = await evalJs(
    `chrome.storage.local.get('geekSidebarSettings').then((g) => g.geekSidebarSettings.reasoningEffort)`
  );
  assert.equal(effortStored, 'low');

  await evalJs(
    makeMockFetchInstall(sseEvents('低强度回答。')) + `;
    (() => {
      const input = document.getElementById('input');
      input.value = '思考强度测试';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btnSend').click();
    })()`
  );
  await sleep(600);
  const lowBody = await evalJs(`window.__calls[0].body`);
  assert.equal(lowBody.thinking && lowBody.thinking.type, 'enabled');
  assert.equal(lowBody.output_config && lowBody.output_config.effort, 'low');
  assert.equal(await evalJs(`document.querySelector('.msg.assistant .content').textContent`), '低强度回答。');

  await evalJs(`document.getElementById('btnNew').click()`);
  await sleep(120);
  await evalJs(`(() => {
    const s = document.getElementById('selectEffort');
    s.value = 'off';
    s.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(60);
  await evalJs(
    makeMockFetchInstall(sseEvents('关闭思考的回答。')) + `;
    (() => {
      const input = document.getElementById('input');
      input.value = '不思考直接答';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btnSend').click();
    })()`
  );
  await sleep(600);
  const offBody = await evalJs(`window.__calls[0].body`);
  assert.equal(offBody.thinking && offBody.thinking.type, 'disabled');
  assert.equal(offBody.output_config, undefined);
  await evalJs(`(() => {
    const s = document.getElementById('selectEffort');
    s.value = 'high';
    s.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await sleep(80);
  console.log('PASS 思考强度档位与请求参数');

  // 16. 等待时三个点逐次放大缩小动画
  const slowStreamInstall = `(() => {
    window.__fetchCalls = [];
    window.fetch = async (url, opts) => {
      window.__fetchCalls.push({ url: String(url), body: opts && opts.body ? JSON.parse(opts.body) : null });
      const enc = new TextEncoder();
      const nl2 = String.fromCharCode(10) + String.fromCharCode(10);
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(enc.encode('event: message_start' + nl2 + 'data: {"type":"message_start"}' + nl2));
          if (opts && opts.signal) {
            opts.signal.addEventListener('abort', () => {
              try { controller.error(new DOMException('Aborted', 'AbortError')); } catch (_) {}
            });
          }
        }
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    return true;
  })()`;

  await evalJs(`document.getElementById('btnNew').click()`);
  await sleep(120);
  await evalJs(
    slowStreamInstall + `;
    (() => {
      const input = document.getElementById('input');
      input.value = '慢问题';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btnSend').click();
    })()`
  );
  await sleep(350);
  const dotsState = await evalJs(`(() => {
    const groups = [...document.querySelectorAll('.msg.assistant .typing-dots')];
    const dotEls = groups[0] ? [...groups[0].querySelectorAll('i')] : [];
    const styles = dotEls.map((el) => {
      const cs = getComputedStyle(el);
      return { name: cs.animationName, delay: cs.animationDelay, width: cs.width };
    });
    const contentEl = document.querySelector('.msg.assistant .content');
    return {
      groups: groups.length,
      dotCount: dotEls.length,
      styles,
      hasCaret: contentEl ? getComputedStyle(contentEl, '::after').content === '"▍"' : false
    };
  })()`);
  assert.equal(dotsState.groups, 1, '等待时应显示一组三点');
  assert.equal(dotsState.dotCount, 3);
  assert.ok(dotsState.styles.every((s) => s.name === 'typing-dot'), '每个点应使用 typing-dot 动画: ' + JSON.stringify(dotsState.styles));
  assert.deepEqual(dotsState.styles.map((s) => s.delay), ['0s', '0.18s', '0.36s']);
  assert.equal(dotsState.hasCaret, false, '不应再显示 ▍ 光标');

  const stopped = await evalJs(`(async () => {
    document.getElementById('btnSend').click();
    await new Promise((r) => setTimeout(r, 200));
    return {
      dots: document.querySelectorAll('.msg.assistant .typing-dots').length,
      streaming: document.getElementById('btnSend').classList.contains('stop')
    };
  })()`);
  assert.equal(stopped.streaming, false);
  assert.equal(stopped.dots, 0);
  console.log('PASS 等待三点逐次缩放动画与停止清理');

  // ================= 记忆功能（内置轻量记忆） =================
  await evalJs(`(async () => {
    document.getElementById('btnNew').click();
    await new Promise((r) => setTimeout(r, 120));
  })()`);

  // 17. 记忆面板打开与卡片区
  const memOpen = await evalJs(`(async () => {
    document.getElementById('btnMemory').click();
    await new Promise((r) => setTimeout(r, 80));
    const overlay = document.getElementById('memoryOverlay');
    const root = document.getElementById('memoryRoot');
    return {
      hidden: overlay.hidden,
      tabs: [...root.querySelectorAll('[data-tab]')].map((b) => b.dataset.tab),
      panel: root.querySelector('[data-panel]') ? root.querySelector('[data-panel]').dataset.panel : null,
      cardKeys: [...root.querySelectorAll('textarea[data-card]')].map((t) => t.dataset.card),
      injectChecked: !!root.querySelector('input[data-field="inject"]:checked')
    };
  })()`);
  assert.equal(memOpen.hidden, false, '记忆面板应打开');
  assert.deepEqual(memOpen.tabs, ['cards', 'entries', 'candidates', 'data']);
  assert.equal(memOpen.panel, 'cards');
  assert.deepEqual(memOpen.cardKeys, ['core', 'rules', 'state', 'profile']);
  assert.equal(memOpen.injectChecked, true, '默认开启对话注入');
  console.log('PASS 记忆面板打开与卡片区');

  // 18. 卡片编辑、条目新增
  await evalJs(`(() => {
    const setCard = (key, value) => {
      const ta = document.querySelector('#memoryRoot textarea[data-card="' + key + '"]');
      ta.value = value;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    };
    setCard('core', '用户叫我 deepseek〔出处：2026-12-30〕');
    setCard('state', '正在测试记忆注入');
    return true;
  })()`);
  await sleep(80);
  await evalJs(`(async () => {
    document.querySelector('#memoryRoot [data-tab="entries"]').click();
    await new Promise((r) => setTimeout(r, 40));
    document.querySelector('#memoryRoot [data-action="toggle-add"]').click();
    await new Promise((r) => setTimeout(r, 40));
    const form = document.querySelector('.mem-add-form');
    const ta = form.querySelector('textarea[data-field="entry-text"]');
    ta.value = '我养了一只叫团子的猫';
    const src = form.querySelector('input[data-field="entry-source"]');
    src.value = '聊天里说的';
    form.querySelector('[data-action="save-entry"]').click();
    await new Promise((r) => setTimeout(r, 60));
  })()`);
  const afterEntry = await evalJs(`(() => ({
    items: [...document.querySelectorAll('#memoryRoot .mem-item')].map((el) => el.textContent),
    hintHidden: document.getElementById('memoryHint').hidden,
    hintText: document.getElementById('memoryHint').textContent
  }))()`);
  assert.ok(afterEntry.items.some((t) => t.includes('我养了一只叫团子的猫')), '新条目应出现在记忆列表');
  assert.equal(afterEntry.hintHidden, false);
  assert.ok(afterEntry.hintText.includes('记忆注入中'), '底部应显示记忆注入提示: ' + afterEntry.hintText);
  const closedMem = await evalJs(`(() => {
    document.getElementById('btnCloseMemory').click();
    return document.getElementById('memoryOverlay').hidden;
  })()`);
  assert.equal(closedMem, true, '关闭后记忆面板应隐藏');

  // 对话 mock：stream=true 走 SSE，其余（摘要）走 JSON
  const memMock = `(() => {
    window.__calls = [];
    const nl = String.fromCharCode(10) + String.fromCharCode(10);
    window.fetch = async (url, opts) => {
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      window.__calls.push({ url: String(url), body });
      if (body && body.stream !== true) {
        return new Response(JSON.stringify({ content: [{ type: 'text', text: '摘要：用户问了团子的事' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const enc = new TextEncoder();
      const chunks = [
        'event: message_start' + nl + 'data: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":900,"cache_creation_input_tokens":0,"output_tokens":1}}}' + nl,
        'event: content_block_start' + nl + 'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}' + nl,
        'event: content_block_delta' + nl + 'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"收到"}}' + nl,
        'event: message_delta' + nl + 'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":25}}' + nl,
        'event: message_stop' + nl + 'data: {"type":"message_stop"}' + nl
      ];
      const stream = new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(enc.encode(x)); c.close(); } });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    return true;
  })()`;
  const sendMemMsg = async (text) => {
    return evalJs(memMock + `;
      (async () => {
        const input = document.getElementById('input');
        input.value = ${JSON.stringify(text)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('btnSend').click();
        await new Promise((r) => setTimeout(r, 450));
        return window.__calls.map((c) => c.body);
      })()`);
  };

  const r1 = await sendMemMsg('团子喜欢吃什么');
  assert.equal(r1.length, 1, '第一轮只应发一次对话请求');
  const sys1 = r1[0].system || '';
  assert.ok(sys1.includes('【核心记忆】') && sys1.includes('用户叫我 deepseek'), '核心卡应注入 system');
  assert.ok(!sys1.includes('【当前状态】'), '状态卡是动态内容，不应放进 system 前缀');
  assert.ok(!sys1.includes('【相关记忆】'), '相关记忆是动态内容，不应放进 system 前缀');
  assert.ok(!sys1.includes('正在测试记忆注入') && !sys1.includes('我养了一只叫团子的猫'), '动态记忆不得进 system');
  assert.ok(!sys1.includes('出处：2026-12-30'), '出处不应注入');
  assert.equal(r1[0].stream, true);
  const lastUser1 = r1[0].messages[r1[0].messages.length - 1];
  assert.equal(lastUser1.role, 'user');
  assert.ok(Array.isArray(lastUser1.content) && lastUser1.content.length >= 2, '动态记忆应作为额外文本块附加到当轮 user 消息');
  assert.equal(lastUser1.content[0].text, '团子喜欢吃什么', '用户原问题应保持完整');
  const dyn1 = lastUser1.content[lastUser1.content.length - 1].text;
  assert.ok(dyn1.includes('【记忆·本轮补充】'), '动态块应带说明头');
  assert.ok(dyn1.includes('【当前状态】') && dyn1.includes('正在测试记忆注入'), '首轮应附加状态卡');
  assert.ok(dyn1.includes('【相关记忆】') && dyn1.includes('我养了一只叫团子的猫'), '相关条目应检索附加');
  assert.equal(r1[0].messages[0].role, 'user');
  // 首轮请求里 messages 只有这一条 user，所以它同时是第 0 条和最后一条；「不写进历史」由第二轮的 messages[0] 断言证明

  const r2 = await sendMemMsg('今天天气好吗');
  const sys2 = r2[0].system || '';
  assert.equal(sys2, sys1, '第二轮 system 应与第一轮逐字一致（稳定前缀，利于缓存命中）');
  assert.ok(!sys2.includes('【当前状态】'), '非首轮不注入状态卡');
  assert.ok(!sys2.includes('我养了一只叫团子的猫'), '不相关条目不注入');
  assert.equal(r2[0].messages.filter((m) => m.role === 'user').length, 2, '第二轮请求应带上两轮用户消息');
  const lastUser2 = r2[0].messages[r2[0].messages.length - 1];
  assert.equal(lastUser2.content, '今天天气好吗', '非首轮且无相关记忆时 user 内容保持纯文本');
  assert.equal(r2[0].messages[0].content, '团子喜欢吃什么', '历史中的第一条 user 仍不带动态记忆');
  console.log('PASS 稳定卡片进 system、动态记忆附加当轮 user（前缀逐轮一致）');

  // 19. 候选扫描、接受与 IndexedDB 持久化
  const r3 = await sendMemMsg('记住我喜欢喝拿铁');
  assert.equal(r3.length, 1, '第三轮只应有对话请求（自动摘要默认关闭）');
  const hint3 = await evalJs(`document.getElementById('memoryHint').textContent`);
  assert.ok(hint3.includes('候选 1'), '线索命中后底部应显示候选数: ' + hint3);

  await evalJs(`(async () => {
    document.getElementById('btnMemory').click();
    await new Promise((r) => setTimeout(r, 60));
    document.querySelector('#memoryRoot [data-tab="candidates"]').click();
    await new Promise((r) => setTimeout(r, 40));
    return true;
  })()`);
  const candBefore = await evalJs(`(() => ({
    text: document.querySelector('#memoryRoot .mem-cand') ? document.querySelector('#memoryRoot .mem-cand').textContent : '',
    acceptBtn: !!document.querySelector('#memoryRoot [data-action="accept-candidate"]')
  }))()`);
  assert.ok(candBefore.text.includes('记住我喜欢喝拿铁'), '候选列表应显示刚扫到的候选');
  assert.equal(candBefore.acceptBtn, true);
  await evalJs(`(async () => {
    document.querySelector('#memoryRoot [data-action="accept-candidate"]').click();
    await new Promise((r) => setTimeout(r, 80));
    return true;
  })()`);
  await sleep(500);
  const persisted = await evalJs(`(async () => {
    const s = await MemoryStore.load();
    const hint = document.getElementById('memoryHint').textContent;
    const storeKeys = await chrome.storage.local.get(null);
    return {
      hasPref: !!(s && s.entries && s.entries.some((e) => e.type === 'preference' && e.text.includes('拿铁'))),
      entryCount: s ? s.entries.length : -1,
      candCount: s ? s.candidates.length : -1,
      hint,
      storageKeys: Object.keys(storeKeys)
    };
  })()`);
  assert.equal(persisted.hasPref, true, '接受后的偏好条目应持久化到 IndexedDB');
  assert.equal(persisted.entryCount, 2, '记忆条目应为 2 条（手动笔记 + 接受的偏好）');
  assert.equal(persisted.candCount, 0, '候选接受后应被清空');
  assert.ok(!persisted.hint.includes('候选'), '候选处理后提示应更新: ' + persisted.hint);
  assert.ok(persisted.storageKeys.every((k) => k !== 'geekMemory'), '记忆不应写进 chrome.storage.local');
  await evalJs(`document.getElementById('btnCloseMemory').click()`);
  console.log('PASS 候选扫描、接受与 IndexedDB 持久化');

  // 20. 自动摘要：开启开关 + 每 2 轮触发（轮次计数包含前面所有测试对话，所以最多试 3 轮）
  await sleep(400);
  const beforeAuto = await evalJs(`(async () => {
    const s = await MemoryStore.load();
    return { autoSummary: s.autoSummary, every: s.summaryEveryTurns, turnCount: s.stats.turnCount };
  })()`);
  assert.equal(beforeAuto.autoSummary, false, '自动摘要默认关闭');
  assert.equal(beforeAuto.every, 4);
  await evalJs(`(async () => {
    document.getElementById('btnMemory').click();
    await new Promise((r) => setTimeout(r, 60));
    document.querySelector('#memoryRoot [data-tab="data"]').click();
    await new Promise((r) => setTimeout(r, 40));
    const autoSummary = document.querySelector('#memoryRoot input[data-field="auto-summary"]');
    autoSummary.checked = true;
    autoSummary.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
    const every = document.querySelector('#memoryRoot select[data-field="summary-every"]');
    every.value = '2';
    every.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
    document.getElementById('btnCloseMemory').click();
    return true;
  })()`);
  await sleep(450);
  const afterSetting = await evalJs(`(async () => {
    const s = await MemoryStore.load();
    return { autoSummary: s.autoSummary, every: s.summaryEveryTurns };
  })()`);
  assert.equal(afterSetting.autoSummary, true, '自动摘要开关应持久化');
  assert.equal(afterSetting.every, 2, '摘要频率应改为每 2 轮');

  let summaryCall = null;
  let attempts = 0;
  while (!summaryCall && attempts < 3) {
    attempts++;
    const calls = await sendMemMsg('测试自动摘要第 ' + attempts + ' 轮');
    summaryCall = calls.find((b) => b && b.stream !== true);
  }
  assert.ok(summaryCall, '开启自动摘要后最多 2 轮应发出摘要请求（attempts=' + attempts + '）');
  assert.ok(String(summaryCall.system || '').includes('摘要'), '摘要请求 system 应为摘要提示');
  const summaryInput = JSON.stringify(summaryCall.messages || []);
  assert.ok(summaryInput.includes('用户：') && summaryInput.includes('助手：'), '摘要输入应包含对话双方');
  await sleep(700);
  const afterSummary = await evalJs(`(async () => {
    const s = await MemoryStore.load();
    const diary = s && s.entries ? s.entries.filter((e) => e.type === 'diary') : [];
    return {
      diaryCount: diary.length,
      diaryText: diary[0] ? diary[0].text : '',
      source: diary[0] ? diary[0].source : '',
      tags: diary[0] ? diary[0].tags : [],
      lastSummaryAt: s && s.stats ? s.stats.lastSummaryAt : 0,
      turnCount: s && s.stats ? s.stats.turnCount : 0
    };
  })()`);
  assert.equal(afterSummary.diaryCount, 1, '应自动生成一条摘要条目');
  assert.ok(afterSummary.diaryText.includes('摘要：用户问了团子的事'));
  assert.ok(afterSummary.source.startsWith('自动摘要'));
  assert.ok(afterSummary.tags.includes('摘要'));
  assert.ok(afterSummary.lastSummaryAt > 0);
  assert.equal(afterSummary.turnCount, beforeAuto.turnCount + attempts, '轮次计数应逐轮累加');
  console.log('PASS 自动摘要（按轮次触发 + 写入 IndexedDB）');

  // 21. 缓存命中率显示（位置 + 数值 + usage 持久化 + 新会话重置）
  await evalJs(`(async () => {
    document.getElementById('btnNew').click();
    await new Promise((r) => setTimeout(r, 120));
  })()`);
  const cacheInit = await evalJs(`(() => {
    const bar = document.getElementById('cacheBar');
    const ctxBar = document.querySelector('.context-bar');
    const composer = document.querySelector('.composer');
    const r = bar.getBoundingClientRect();
    const c = ctxBar.getBoundingClientRect();
    const m = composer.getBoundingClientRect();
    return {
      text: document.getElementById('cacheText').textContent,
      afterContext: r.top >= c.bottom - 1,
      beforeComposer: r.bottom <= m.top + 1
    };
  })()`);
  assert.equal(cacheInit.text, '缓存命中 —', '无用量数据时显示占位');
  assert.equal(cacheInit.afterContext, true, '缓存条应在上下文工具条（读取页面）之后');
  assert.equal(cacheInit.beforeComposer, true, '缓存条应在输入框之前');

  const cacheCalls = await sendMemMsg('缓存测试一轮');
  assert.equal(cacheCalls[0].stream, true, '第一条请求应是对话流式请求');
  const cacheUi = await evalJs(`(() => ({
    text: document.getElementById('cacheText').textContent,
    title: document.getElementById('cacheBar').title
  }))()`);
  assert.equal(cacheUi.text, '缓存命中 90%', '命中率应为 cache_read/(input+cache_read+cache_creation)=900/1000: ' + cacheUi.text);
  assert.ok(cacheUi.title.includes('900') && cacheUi.title.includes('1000') && cacheUi.title.includes('25'), '悬停明细应包含命中/总输入/输出: ' + cacheUi.title);

  await sleep(900);
  const savedUsage = await evalJs(`(async () => {
    const d = await chrome.storage.local.get('geekSidebarState');
    const s = d.geekSidebarState;
    const conv = s.conversations.find((c) => c.id === s.activeId);
    const last = [...conv.messages].reverse().find((m) => m.role === 'assistant');
    return last && last.usage ? last.usage : null;
  })()`);
  assert.equal(savedUsage && savedUsage.cache_read_input_tokens, 900, 'usage 应随消息持久化');
  assert.equal(savedUsage && savedUsage.output_tokens, 25, 'message_delta 的 output_tokens 应合并进 usage');
  assert.equal(savedUsage && savedUsage.input_tokens, 100, 'message_start 的 input_tokens 应保留');

  // 切回有缓存数据的旧会话：显示该会话最近一次回复的命中率
  await evalJs(`(async () => {
    document.getElementById('btnHistory').click();
    await new Promise((r) => setTimeout(r, 80));
    const items = [...document.querySelectorAll('#historyList .history-item')];
    const target = items.find((el) => !el.classList.contains('active'));
    target.click();
    await new Promise((r) => setTimeout(r, 120));
  })()`);
  const cacheAfterSwitch = await evalJs(`document.getElementById('cacheText').textContent`);
  assert.equal(cacheAfterSwitch, '缓存命中 90%', '切回旧会话应显示该会话的命中率: ' + cacheAfterSwitch);
  console.log('PASS 缓存命中率显示（位于读取页面与输入框之间，90%，usage 持久化、按会话恢复）');

  // 22. 协议适配层：设置里切换 OpenAI 兼容协议、分协议保存、请求构造与流式解析
  const provUi = await evalJs(`(async () => {
    document.getElementById('btnSettings').click();
    await new Promise((r) => setTimeout(r, 80));
    const sel = document.getElementById('selectProvider');
    const options = [...sel.options].map((o) => o.value);
    const before = {
      provider: sel.value,
      apiKey: document.getElementById('inputApiKey').value,
      baseUrl: document.getElementById('inputBaseUrl').value,
      model: document.getElementById('inputModel').value,
      effortDisabled: document.getElementById('selectEffort').disabled
    };
    sel.value = 'openai';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
    const afterSwitch = {
      apiKey: document.getElementById('inputApiKey').value,
      baseUrl: document.getElementById('inputBaseUrl').value,
      model: document.getElementById('inputModel').value,
      label: document.getElementById('labelApiKey').textContent,
      effortDisabled: document.getElementById('selectEffort').disabled
    };
    const d0 = await chrome.storage.local.get('geekSidebarSettings');
    const notYetSaved = d0.geekSidebarSettings && d0.geekSidebarSettings.provider;
    document.getElementById('inputApiKey').value = 'sk-openai-test';
    document.getElementById('inputBaseUrl').value = 'https://api.openai.com/v1';
    document.getElementById('inputModel').value = 'gpt-test-model';
    document.getElementById('btnSaveSettings').click();
    await new Promise((r) => setTimeout(r, 80));
    const d1 = await chrome.storage.local.get('geekSidebarSettings');
    const se = d1.geekSidebarSettings || {};
    return {
      options, before, afterSwitch, notYetSaved,
      saved: {
        provider: se.provider,
        topKey: se.apiKey,
        closed: document.getElementById('settingsOverlay').hidden,
        effortDisabled: document.getElementById('selectEffort').disabled,
        deepseek: (se.providers && se.providers['deepseek-anthropic']) || null,
        openai: (se.providers && se.providers.openai) || null
      }
    };
  })()`);
  assert.ok(provUi.options.includes('deepseek-anthropic') && provUi.options.includes('openai'), '设置里应有两种协议可选');
  assert.equal(provUi.before.provider, 'deepseek-anthropic', '默认协议应为 DeepSeek Anthropic 兼容');
  assert.equal(provUi.before.apiKey, 'sk-test-123');
  assert.equal(provUi.before.model, 'deepseek-v4.1-flash');
  assert.equal(provUi.before.effortDisabled, false, 'DeepSeek 协议下思考档位可用');
  assert.equal(provUi.afterSwitch.apiKey, '', '新协议的 key 不应沿用 DeepSeek 的 key');
  assert.equal(provUi.afterSwitch.baseUrl, 'https://api.openai.com/v1', '切到 OpenAI 应显示其默认 base URL');
  assert.equal(provUi.afterSwitch.model, 'gpt-4o-mini', '切到 OpenAI 应显示其默认模型');
  assert.ok(provUi.afterSwitch.label.includes('OpenAI'), 'API Key 标签应随协议变化: ' + provUi.afterSwitch.label);
  // 未保存前主界面仍按生效协议（DeepSeek）运行，所以思考档位此时仍可用；保存后才禁用（见 saved.effortDisabled）
  assert.equal(provUi.afterSwitch.effortDisabled, false, '只是切换下拉未保存时，主界面生效状态不应变化');
  assert.equal(provUi.notYetSaved, 'deepseek-anthropic', '只是切换下拉未保存时，生效协议不应变化');
  assert.equal(provUi.saved.provider, 'openai', '保存后生效协议应为 openai');
  assert.equal(provUi.saved.topKey, 'sk-openai-test');
  assert.equal(provUi.saved.closed, true, '保存后设置弹窗应关闭');
  assert.equal(provUi.saved.effortDisabled, true, '保存 OpenAI 配置后思考档位保持禁用');
  assert.equal(provUi.saved.deepseek && provUi.saved.deepseek.apiKey, 'sk-test-123', 'DeepSeek 的 key 应保留在分协议配置里');
  assert.equal(provUi.saved.deepseek && provUi.saved.deepseek.model, 'deepseek-v4.1-flash', 'DeepSeek 的模型名应保留');
  assert.deepEqual(provUi.saved.openai, { apiKey: 'sk-openai-test', baseUrl: 'https://api.openai.com/v1', model: 'gpt-test-model' }, 'OpenAI 配置应独立保存');

  const oaMock = `(() => {
    window.__calls = [];
    const nl = String.fromCharCode(10) + String.fromCharCode(10);
    window.fetch = async (url, opts) => {
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      window.__calls.push({ url: String(url), headers: opts && opts.headers, body });
      if (!body || body.stream !== true) {
        return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '摘要：测试' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const enc = new TextEncoder();
      const chunks = [
        'data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: '先想一下' } }] }) + nl,
        'data: ' + JSON.stringify({ choices: [{ delta: { content: '你好' } }] }) + nl,
        'data: ' + JSON.stringify({ choices: [{ delta: { content: '，来自 OpenAI 协议。' } }] }) + nl,
        'data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 33, prompt_tokens_details: { cached_tokens: 900 } } }) + nl,
        'data: [DONE]' + nl
      ];
      const stream = new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(enc.encode(x)); c.close(); } });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    return true;
  })()`;
  const oaResult = await evalJs(oaMock + `;
    (async () => {
      const input = document.getElementById('input');
      input.value = ${JSON.stringify('用 OpenAI 协议打个招呼')};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btnSend').click();
      await new Promise((r) => setTimeout(r, 700));
      const assistants = [...document.querySelectorAll('#messages .msg.assistant')];
      const last = assistants[assistants.length - 1];
      return {
        calls: window.__calls,
        reply: last ? ((last.querySelector('.content') || {}).textContent || '') : '',
        thinking: last ? [...last.querySelectorAll('.thinking .think-line')].map((el) => el.textContent) : [],
        cacheText: document.getElementById('cacheText').textContent,
        cacheTitle: document.getElementById('cacheBar').title
      };
    })()`);
  const oaDialog = oaResult.calls.filter((c) => c.body && c.body.stream === true);
  assert.equal(oaDialog.length, 1, '应只发一次 OpenAI 对话流式请求');
  const oaCall = oaDialog[0];
  assert.equal(oaCall.url, 'https://api.openai.com/v1/chat/completions', 'OpenAI 协议应请求 /chat/completions');
  assert.equal(oaCall.headers.Authorization, 'Bearer sk-openai-test', '应使用 Bearer 鉴权');
  assert.equal(oaCall.headers['x-api-key'], undefined, 'OpenAI 协议不应带 x-api-key');
  assert.equal(oaCall.headers['anthropic-version'], undefined, 'OpenAI 协议不应带 anthropic-version');
  assert.equal(oaCall.body.model, 'gpt-test-model', '应使用 OpenAI 协议下保存的模型名');
  assert.equal(oaCall.body.stream, true);
  assert.equal(oaCall.body.stream_options && oaCall.body.stream_options.include_usage, true, '应开启 include_usage');
  assert.equal(oaCall.body.messages[0].role, 'system', '稳定记忆应作为首条 system 消息');
  assert.ok(oaCall.body.messages[0].content.includes('【核心记忆】') && oaCall.body.messages[0].content.includes('用户叫我 deepseek'), 'system 应是稳定记忆卡片');
  const oaLastUser = oaCall.body.messages[oaCall.body.messages.length - 1];
  assert.equal(oaLastUser.role, 'user');
  assert.ok(String(oaLastUser.content).includes('用 OpenAI 协议打个招呼'), '最后一条 user 应带上本轮提问');
  assert.ok(!('thinking' in oaCall.body) && !('output_config' in oaCall.body), 'OpenAI 协议不应带 Anthropic 专用思考参数');
  assert.ok(oaResult.reply.includes('你好') && oaResult.reply.includes('OpenAI 协议'), 'OpenAI 流式文本应渲染出来: ' + oaResult.reply);
  assert.ok(oaResult.thinking.some((t) => t.includes('先想一下')), 'delta.reasoning_content 应渲染为思考内容');
  assert.equal(oaResult.cacheText, '缓存命中 90%', 'OpenAI usage 归一化后命中率应为 900/1000，实际: ' + oaResult.cacheText);
  assert.ok(oaResult.cacheTitle.includes('900') && oaResult.cacheTitle.includes('1000') && oaResult.cacheTitle.includes('33'), '悬停明细应包含 OpenAI 归一化后的用量: ' + oaResult.cacheTitle);

  // 切回 DeepSeek 协议：各自的配置被恢复，思考档位恢复可用
  const backUi = await evalJs(`(async () => {
    document.getElementById('btnSettings').click();
    await new Promise((r) => setTimeout(r, 80));
    const sel = document.getElementById('selectProvider');
    sel.value = 'deepseek-anthropic';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
    const form = {
      apiKey: document.getElementById('inputApiKey').value,
      baseUrl: document.getElementById('inputBaseUrl').value,
      model: document.getElementById('inputModel').value,
      effortDisabled: document.getElementById('selectEffort').disabled,
      label: document.getElementById('labelApiKey').textContent
    };
    document.getElementById('btnSaveSettings').click();
    await new Promise((r) => setTimeout(r, 80));
    return {
      form,
      closed: document.getElementById('settingsOverlay').hidden,
      effortDisabledAfter: document.getElementById('selectEffort').disabled
    };
  })()`);
  assert.equal(backUi.form.apiKey, 'sk-test-123', '切回 DeepSeek 应恢复它自己的 API Key');
  assert.equal(backUi.form.baseUrl, 'https://api.deepseek.com/anthropic', '切回 DeepSeek 应恢复它自己的 base URL');
  assert.equal(backUi.form.model, 'deepseek-v4.1-flash', '切回 DeepSeek 应恢复它自己的模型名');
  assert.equal(backUi.form.effortDisabled, true, '保存前主界面仍按 OpenAI 协议运行，思考档位仍在禁用');
  assert.equal(backUi.effortDisabledAfter, false, '保存切回 Anthropic 协议后思考档位应恢复可用');
  assert.ok(backUi.form.label.includes('DeepSeek'), 'API Key 标签应切回 DeepSeek: ' + backUi.form.label);
  assert.equal(backUi.closed, true);
  console.log('PASS 协议适配层（设置切换与分协议保存、OpenAI 请求构造/流式/usage 归一化、思考档位禁用）');

  console.log('\n端到端冒烟测试全部通过');
  exitCode = 0;
} catch (err) {
  console.error('测试失败：', err.message || err);
  exitCode = 1;
} finally {
  try {
    if (pageServer) pageServer.close();
  } catch (_) {
    // 忽略
  }
  try {
    if (pageCdp) await pageCdp.send('Browser.close');
  } catch (_) {
    // 忽略
  }
  await sleep(600);
  try {
    child.kill();
  } catch (_) {
    // 忽略
  }
  await sleep(300);
  try {
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (_) {
    // 临时目录清理失败不影响结果
  }
}

process.exit(exitCode);
