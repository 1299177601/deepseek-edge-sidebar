# DeepSeek Edge Sidebar

Edge 侧边栏 AI 聊天扩展（Manifest V3，纯 HTML / CSS / JS，无构建），默认接入 DeepSeek 的 Anthropic 兼容端点，也支持 OpenAI 兼容接口（ChatGPT 等）；协议适配层可扩展。支持 SSE 流式输出、本地会话历史、清空会话、读取当前网页、快捷键截图提问、思考强度选择、内置跨会话记忆与缓存命中率显示。

## 这个项目给谁用

定位是「自带 API Key 的本地优先浏览器侧边栏 AI 客户端」，不是平台，也不是 SaaS。

**适合：**
- 带自己 DeepSeek API Key、想在浏览器里随手提问的个人用户——开发者、写作者、做研究的人。
- 想二次开发的人：纯 HTML / JS / CSS、无依赖、有单元测试，换模型端点、改界面、调记忆策略都省事。
- 把代码当学习样本的开发者：MV3 侧边栏、Anthropic / OpenAI 兼容 SSE 流式解析、协议适配层、IndexedDB 记忆、缓存前缀处理都拆成了可读、可单测的模块。

**不适合 / 不打算做：**
- Anthropic, PBC 及其关联方——许可证已排除。
- 多租户、云端存储、计费平台等 SaaS 方向：本地优先，用户数据不出浏览器，项目没有服务器。

## 功能（MVP）

- 侧边栏聊天面板：Enter 发送，Shift+Enter 换行，长文本自动增高
- SSE 流式输出（Anthropic Messages 事件，或 OpenAI Chat Completions 事件；由协议适配器归一化）
- 停止生成（流式时发送按钮变为停止）
- 模型可配：默认 `deepseek-v4.1-flash`，可在设置里改成其他模型名
- 多协议适配：设置里可切换「接口协议」——DeepSeek（Anthropic 兼容，默认）或 OpenAI 兼容（ChatGPT 等）；每个协议各自保存 API Key / Base URL / 模型名。新增协议只需在 `providers.js` 注册一个适配器（见 [CONTRIBUTING.md](CONTRIBUTING.md)）
- 若模型返回 thinking 块，会以可折叠“思考过程”展示；展开时文字逐行淡入（每行延迟 35ms），流式期间实时追加；回复完成后自动折叠
- 思考强度：输入框下方“思考”下拉可选 关闭 / 低 / 高 / 最高（默认 高），仅在 DeepSeek（Anthropic 兼容）协议下可用。关闭时发送 `thinking: {type: "disabled"}`，其余发送 `thinking: {type: "enabled"}` + `output_config: {effort: "low" | "high" | "max"}`；OpenAI 兼容协议下该下拉禁用、不发送这些字段
- 缓存命中率显示：输入框上方（“读取页面 / 读一次 / 截图”工具条与输入框之间）显示最近一次回复的输入 token 缓存命中率，如“缓存命中 98%”，悬停可看命中 / 总输入 / 输出 tokens。数值来自服务端流式 `usage`（`message_start` 与 `message_delta.usage` 合并），随消息保存在本地历史里，切换会话时按该会话最近一条回复显示；还没有数据时显示“缓存命中 —”
- 等待回复时显示三个点依次放大缩小的波浪动画
- 本地会话历史：新建会话、切换会话、删除会话，最多保留 50 条
- 清空当前会话
- 网页联动（默认关闭）：
  - 输入框下方“网页上下文”开关：开启后，每次发送都会自动把当前活动网页的正文（最多 12000 字符）随问题一起发给模型
  - “读取当前页”按钮：只读当前网页一次，不改变开关状态；读取结果以“已读取 · 标题 · N 字”显示，可移除
  - 网页内容以【网页标题】【网页地址】【网页正文】结构作为用户消息的附加文本块发送
- 快捷键截图（默认 `Ctrl+Shift+Y`）：
  - 截图当前可见标签页并作为图片随下一条消息发送，最多可附带 4 张，可逐张移除
  - 设置里“截图快捷键”可点击录制自定义组合（至少一个 Ctrl / Alt / Shift + 主键）；Esc 取消，Backspace 清空表示禁用；点“恢复默认”回到 `Ctrl+Shift+Y`
  - 全局有效（侧边栏或网页获得焦点时都能触发）；设置页快捷键栏会显示当前按键
- 内置跨会话记忆（参考木偶记忆的轻量实现，纯前端、无构建）：
  - 顶栏脑图标打开「记忆」面板：卡片 / 记忆 / 候选 / 数据四个标签页
  - 四张卡片：核心记忆（上限 600 字）、行为规则（800 字）、当前状态（400 字，仅首轮注入）、用户画像（600 字）；文本里的 `〔出处：…〕` 与 `｜来源：…` 不计字数、不会被注入
  - 注入（缓存友好）：每轮固定发送核心 / 规则 / 画像三张卡片作为 `system`，逐轮逐字一致；会变化的「当前状态」（仅首轮）+ 按当轮问题检索的最多 3 条相关条目，作为附加文本块接在当轮用户消息末尾（不写进历史）。这样 system 与历史消息前缀每轮保持不变，DeepSeek 服务端的前缀缓存才容易命中；总长度上限约 3000 字
  - 记忆条目分事实 / 规则 / 偏好 / 笔记 / 摘要五种，可标废、恢复、删除；助手和用户消息气泡 hover 时有「记住」按钮，一键存为笔记
  - 候选：发送消息时本地词表扫描（零模型调用、不花钱），像“记住我喜欢…”“以后不要…”“我不吃…”这类话会进入候选；底部显示「候选 N」，到候选页接受后才写入长期记忆
  - 自动摘要（默认关闭）：数据页开启后，每 N 轮（2～20 可选）用当前模型把最近对话压缩成一条「摘要」条目，会消耗 token
  - 记忆面板数据页可导出 / 导入 JSON、清空全部记忆
  - 记忆存本机 `IndexedDB`，与 `chrome.storage.local` 里存的 API Key、会话历史分开
- API Key 在设置里填写，存 `chrome.storage.local`，代码里不写死
- 请求失败时展示 HTTP 状态码与接口返回的错误信息
- 自动适配系统浅色 / 深色主题
- 电台实时翻译（顶栏无线电图标打开浮层面板，默认隐藏）：
  - 抓取当前窗口活动标签页的实时音频（`tabCapture` + offscreen document），同时在本地回放，保持标签页原声正常播放
  - offscreen 内用 Web Audio Analyser 按 150ms 采样做 VAD：能量超过底噪阈值（侧栏滑块 -70～-20 dB，默认 -40 dB，实时生效）后进入说话状态，静音持续 1.2s（可配 0.6～3s）后用 MediaRecorder 打包 webm/opus 分片；电平表显示实时 dB 与阈值线
  - 切段模式可在面板顶部切换：**电台模式**（上面的静音触发逻辑，默认）与**视频模式**（按固定时长窗口切段，时长可配 3–60 秒，默认 10 秒；不依赖静音，但窗口内基本低于阈值、没有人声时会自动跳过不送转写）；两种模式共用同一个电平阈值与电平表，适合连续讲话的视频/播客类音频
  - 视频模式做重叠与衔接：相邻窗口重叠约 2 秒（上一窗口尾部 8 个 250ms 分片放进下一段开头，每段仍是 header + cluster 的合法 WebM）；转写时把上一段尾部文本作为 Whisper 的 `prompt` 字段，转写后自动去掉当前段开头与上一段结尾重复的词（先做「完全对齐」匹配；再做错位匹配：取两段之间最长的公共连续词片段，贴上一段结尾或贴当前段开头时 ≥2 词即删，两端都不贴时需 ≥5 词以防误删 `thank you for` 这类常见短语；整段都是重复则跳过不显示）；并清理窗口切边产生的截断残词（如 `li-` 这类以字母+连字符结尾的半词，按原样发出去时变成「...and」而不是「...and li-」）
  - 分片发到本地 Whisper 兼容接口（默认 `http://127.0.0.1:8010/v1/audio/transcriptions`，模型默认 `small`，URL 与模型名可配）转写；源语言可在电台设置里选（默认英语，共 18 种语言 + 「自动检测」）。英语素材保留美国警用术语提示词与术语解读；其他语言素材（中文、日语、韩语等）走通用字幕翻译提示词，把原文翻成自然中文、不套用美国警用术语表；选「自动检测」时不发送 `language` 字段，由 Whisper 自行判断源语言（服务端默认 `auto`，需要 `whisper-server` 最新版）。转写按原顺序合并，乱序返回的片段自动丢弃或按序拼接。默认端口用 8010 而非 8000，是因为本机 8000 上 whisper 的 `127.0.0.1` 监听与文明6 MCP（`civ_mcp`）的 `0.0.0.0` 监听重叠，浏览器请求偶发被 civ_mcp 接走返回 404；已保存的旧默认 8000 地址会在扩展加载时自动迁到 8010 并写回存储，用户自定义的其他地址不受影响
  - 调用 DeepSeek（默认 `https://api.deepseek.com/chat/completions`，模型默认 `deepseek-chat`）把英文调度/字幕文本翻译成自然中文（不再限定警用文本，内置警用术语仍会解读），**翻译上下文按会话管理**：
    - 电台/视频字幕按会话保存到本机 IndexedDB（`radioTranslateSessions`）：首次进入自动建一个会话，可重命名、切换、删除；切换后字幕区显示该会话的历史消息，新会话不会串上下文
    - 每个会话可写一段「本会话提示词」（例如视频背景、人物名、风格要求），随会话保存，修改后下一句起生效，并放进每次翻译的 system 提示里
    - 每次翻译发给模型的内容＝固定系统提示词 + 本会话提示词 +（摘要模式）会话摘要 + 最近 N 条已完成的双语上下文（N 默认 6，可在设置改 0–12）+ 当前片段 +（可选）插话问答；更早的内容只留在本机，不再逐条发给模型
    - **增量摘要**：每新增 20 条已完成译文、或停止监听后，用当前 DeepSeek 模型把「上次摘要之后的新译文」压缩成不超过 200 字的摘要并续写回会话（`summaryUpToSeq` 记录覆盖到哪一条；失败时保留旧摘要，下次停止监听会重试）。设置里选「不带摘要（省 token）」则不生成摘要，只发会话提示词 + 最近 N 条；开关只影响后续翻译，不会对旧会话做批量压缩
    - 会话记录与摘要只存本机；DeepSeek 每次只收到上下文窗口里的内容
  - **插话纠错**（监听中可用）：字幕区下方是「插话纠错」输入框（胶囊输入框 + 气泡，纯 CSS 无外部依赖）。监听中输入问题回车发送：立即打断正在进行的翻译请求（不打断 ASR 转写与切段），带本会话提示词 / 会话摘要 / 最近 N 条已完成双语 / 上一次插话问答直接问 DeepSeek；被打断的那一句自动放回队首、插话回答完成后重试，不显示失败；回答以气泡形式显示最近 4 条，并存入当前会话（`role: interjection` / `assistant`，不计入「最近 N 条」翻译上下文、也不参与摘要）。每次只允许一条插话在回答中；开始监听前输入框禁用；清空字幕时气泡一起清掉。气泡区默认自动贴底显示最新问答（新问题、回答到达、切换会话时）；用户用滚轮/拖动滚动条/触摸接管后以用户为准、不再自动拽回，滚回最底部后恢复跟随
  - **连接测试**：设置抽屉最下方有「测试连接（Whisper + DeepSeek）」按钮。点击后显示两项结果：本地 Whisper 是否连通（HTTP 状态与耗时、服务端 `default_language`——`auto` 会标注「自动检测」、已加载模型、扩展当前源语言以及请求时是否发送 `language`）；DeepSeek 是否连通（耗时、**请求里发送的模型名**与**接口响应里的 `model` 字段**、接口地址）。Whisper 只请求一次 `/health`（从转写地址推导，不发音频）；DeepSeek 发一条极短测试消息（`max_tokens: 8`，可能消耗极少量 token），使用当前已保存的设置与 Key 复用逻辑。未监听时会先让后台创建 offscreen 文档来执行探测，不改变监听状态
  - 内置美国警用无线电术语解读（10-codes、Code 1/2/3、BOLO 等；源语言为英语时启用），译文下方可展开「术语解读」
  - 字幕区滚动展示英文原文 + 中文译文；顶栏可清空当前字幕。默认自动贴底跟随：新字幕到达、中文译文渲染把条目撑高时都会滚到最新；用户用滚轮/鼠标/触摸接管后立即停止跟随并取消排队的自动滚动，不与用户抢滚动权限，新字幕只累计成「↓ N 条新字幕」按钮，点它或自己滚回最底部才恢复跟随
  - 所有配置持久化在 `chrome.storage.local`（键名 `radioAsrUrl`、`radioAsrModel`、`radioSourceLang`、`radioDeepseekUrl`、`radioDeepseekKey`、`radioDeepseekModel`、`radioMaxTokens`、`radioThresholdDb`、`radioSilenceMs`、`radioHistoryCount`、`radioSummaryMode`、`radioSegmentMode`、`radioFixedSegmentMs`、`radioActiveSessionId`）；DeepSeek Key 可单独填，留空时复用主设置里 DeepSeek（Anthropic 兼容）协议的 Key，不复制到电台存储
  - 捕获状态与当前字幕列表存在 `chrome.storage.session`（浏览器重启后清空）；电台会话、全部消息与摘要存在本机 IndexedDB（`radioTranslateSessions`），关掉浏览器再开也还在，手动「清空」只清当前会话的消息并把该会话摘要一并清空

## 安装（Edge 开发者模式）

1. 打开 `edge://extensions/`
2. 打开左下角（或右上角）的“开发人员模式”
3. 点击“加载解压缩的扩展”，选择本目录（`edge-ai-sidebar`，含 `manifest.json` 的那一层）
4. 点击工具栏上的扩展图标即可打开侧边栏（如果图标被折叠在拼图菜单里，先在扩展列表点“固定”或右键选“在边栏中显示”）
5. 更新代码后，在 `edge://extensions/` 点本扩展的“重新加载”即可生效（已打开的侧边栏需关掉重开）

## 配置 API Key

点击侧边栏右上角设置图标（滑杆图标）：

- **接口协议**：可选 `DeepSeek（Anthropic 兼容）`（默认）或 `OpenAI 兼容（ChatGPT 等）`。切换时表单会换成该协议自己的 API Key / Base URL / 模型名；点「保存」后才生效（未保存前主界面仍按原协议运行），各协议的配置分别保存在 `chrome.storage.local`
- **API Key**：`sk-...`，按协议分别保存，仅本机可见
- **Base URL**：可填接口根地址（扩展自动补全路径），也可直接填完整路径。默认值：DeepSeek（Anthropic 兼容）`https://api.deepseek.com/anthropic`；OpenAI 兼容 `https://api.openai.com/v1`
- **模型**：默认 `deepseek-v4.1-flash`；OpenAI 协议默认占位为 `gpt-4o-mini`（以账号实际可用为准）。要换模型在设置里填模型名即可
- **截图快捷键**：点击输入框后按组合键录制；Esc 取消，Backspace 清空为禁用
- 设置里「请求地址」会实时显示补全后的完整请求地址

请求格式由当前协议决定。

**DeepSeek（Anthropic 兼容）**：

```http
POST https://api.deepseek.com/anthropic/v1/messages
Content-Type: application/json
x-api-key: <你的 API Key>
anthropic-version: 2023-06-01
```

请求体：`{ model, max_tokens: 4096, stream: true, messages, system?, thinking?, output_config? }`。

**OpenAI 兼容（ChatGPT 等）**：

```http
POST https://api.openai.com/v1/chat/completions
Content-Type: application/json
Authorization: Bearer <你的 API Key>
```

请求体：`{ model, messages, max_completion_tokens?, stream: true, stream_options: { include_usage: true } }`。`system` 作为首条 system 消息；图片转成 `image_url`（data URL）；思考强度下拉在此协议下禁用，不发送 Anthropic 专用字段。流式响应按 `choices[0].delta.content` / `delta.reasoning_content` / `usage` 解析，并归一化成与 Anthropic 相同的 usage 字段用于缓存命中率显示。

网页上下文以用户消息的附加文本块发送（结构见 `content-builder.js` 的 `buildPageText`）；截图以 base64 图片块发送：

```json
{ "role": "user", "content": [
  { "type": "text", "text": "..." },
  { "type": "image", "source": { "type": "base64", "media_type": "image/jpeg", "data": "..." } }
] }
```

截图会先压缩：最长边缩到 1280px 以内，JPEG 质量 0.78，避免大图撑爆上下文。

## 文件结构

```
edge-ai-sidebar/
├─ LICENSE                MIT + No Claude 许可证（MITNC-1.0）
├─ .gitignore             忽略本地临时文件与密钥/备份
├─ manifest.json          MV3 清单：sidePanel、storage、scripting、tabCapture、offscreen、activeTab、host_permissions
├─ background.js          点击工具栏图标打开侧边栏；协调电台 offscreen 文档（创建/关闭、捕获状态、标签页生命周期）
├─ sidepanel.html         侧边栏页面（聊天区 + 历史抽屉 + 设置弹窗 + 电台浮层宿主与模板）
├─ sidepanel.css          样式（浅色/深色自适应 + 电台浮层宿主）
├─ sidepanel.js           聊天、SSE 流式、会话历史、设置、网页读取、截图、快捷键、记忆注入与自动摘要
├─ providers.js           协议适配层：DeepSeek Anthropic 兼容 / OpenAI 兼容（请求构造、SSE 归一化、usage 归一化）
├─ content-builder.js     网页文本与图片消息构造（纯函数，可单测）
├─ sse-parser.js          SSE 分块解析器（纯函数，可单测）
├─ memory-core.js         记忆核心逻辑（纯函数：状态归一化、卡片/条目/候选/检索/注入/摘要提示词/导入导出）
├─ memory-store.js        IndexedDB 持久化
├─ memory-ui.js           记忆面板渲染与交互（卡片 / 记忆 / 候选 / 数据）
├─ radio-terms.js         警用无线电术语表（10-codes、Code 1/2/3、BOLO 等）与系统提示词
├─ radio-sessions.js      电台/视频字幕的会话持久化与上下文组装（IndexedDB，带内存兜底，可单测）
├─ radio-offscreen.html   电台离屏文档
├─ radio-offscreen.js     tabCapture 音频流、本地回放、Web Audio VAD、webm/opus 打包、Whisper 转写、DeepSeek 翻译
├─ radio-panel.js         电台面板逻辑（启停、灵敏度滑块、实时电平、双语字幕、设置持久化），挂在 Shadow DOM 中
├─ radio-panel.css        电台面板样式（Shadow DOM 内使用 `:host`，与主侧栏互不影响）
├─ icons/                 扩展图标 16/32/48/128
├─ tools/make-icons.ps1   重新生成图标（PowerShell + System.Drawing，可选）
├─ test/sse-parser.test.js 解析器测试
├─ test/content-builder.test.js 内容构造测试
├─ test/memory-core.test.js 记忆核心逻辑单测
├─ test/providers.test.js 协议适配层单测
├─ test/radio-selftest.mjs 电台自测（Node 即可运行，不需要浏览器）
├─ CONTRIBUTING.md        贡献指南（含“如何新增一个接口协议”）
└─ test/edge-cdp.test.mjs  端到端冒烟测试（无头 Edge + Chrome DevTools Protocol）
```

## 测试

需要 Node 18+：

```
node test/sse-parser.test.js
node test/content-builder.test.js
node test/memory-core.test.js
node test/providers.test.js
node --check sidepanel.js
node --check background.js
node --check content-builder.js
node --check memory-core.js
node --check memory-store.js
node --check memory-ui.js
node --check providers.js
node --check radio-offscreen.js
node --check radio-panel.js
node --check radio-terms.js
node --check radio-sessions.js
node test/radio-selftest.mjs    # 电台自测：译文解析/过滤/多语言提示词/源语言/会话/摘要/插话/VAD/打包/background 队列/DOM id 对齐/manifest 引用
node test/edge-cdp.test.mjs    # 可选：用无头 Edge 加载扩展跑端到端冒烟，需要 Edge 在默认安装路径
```

`test/radio-selftest.mjs` 在 Node 的 `vm` 里加载 `radio-terms.js`、`radio-sessions.js` 与 `radio-offscreen.js`（桩掉 chrome 与 fetch），验证译文 JSON 解析与兜底、纯非语音片段过滤、系统提示词与本会话提示词/摘要/双语上下文/插话的拼接、术语表结构、VAD 起音/1.2s 静音切片、视频模式固定窗口切段与静音窗口跳过、相邻窗口 2 秒重叠打包（文件头只出现一次）、重叠文本去重（完全对齐 + 错位最长公共片段 + 截断残词清理）与 Whisper prompt 传递、WebM 打包（文件头只出现一次 + 预卷缓冲）、background 的启动/停止/重复启动/启动失败串行队列、侧栏 `$('id')` 与 sidepanel.html 中 id 的对齐、manifest 引用文件存在；以及历史条数默认 6 且夹取 0–12、摘要模式关闭、会话模块的增删改查与按 id 去重、摘要 + 最近 N 对 + 插话的上下文组装、插话纠错的提示词/端点纠正/入口校验/抢占打断翻译并在回答完成后自动重排重试/翻译队列等待插话完成、DeepSeek 响应体读取阶段被 abort 时不误报「不是合法 JSON」、postChat 返回体异常（瞬时非 JSON 的 200 响应重试一次后成功、4xx 不重试、响应体读取阶段因主动中止抛出 TypeError 仍按 AbortError 处理、失败文案带 HTTP 状态与 Content-Type）、连接测试（`/health` 地址推导、Whisper 探测成功/404/连不上、DeepSeek 探测的请求模型与响应 `model` 字段、401 报错透传、无 Key 提示）；以及源语言选项：默认 `en` 且非法值回退 `en`、18 种语言 + `auto`、英语保留警用提示词与术语表、其他语言与自动检测走通用提示词且不带术语表、非拉丁文字不再被过滤丢弃、`language` 字段只在具体源语言时发送（`auto` 不发送）、中日韩无空格文本按字符级去重；以及最大输出 tokens 可配（默认 8000、钳制 256–32768、存储键映射、翻译按配置额度请求、内容为空时翻倍重试一次、到 32768 上限不再重试并给出调大提示），共 54 项。

`test/edge-cdp.test.mjs` 会以临时 profile 启动无头 Edge，加载本扩展，mock `window.fetch` 验证流式输出、请求头、历史落盘、会话切换、清空会话、HTTP 401 错误提示、网页读取开关与手动读取、自定义快捷键与截图、图片消息、思考强度请求参数、等待三点动画与思考逐行动画、记忆面板与卡片/条目注入（稳定前缀 + 动态块）、候选扫描与接受、IndexedDB 持久化、自动摘要按轮次触发、缓存命中率显示与 usage 持久化、协议适配层（设置里切换 OpenAI 兼容协议、分协议保存、OpenAI 请求构造 / 流式 / usage 归一化、思考档位禁用），共 22 项，不会消耗真实 API Key。

## 参与贡献

欢迎 fork 与 pull request。想加新的接口协议（Gemini 等）？见 [CONTRIBUTING.md](CONTRIBUTING.md)：在 `providers.js` 里写一个适配器并注册到 `Providers.list`，设置里的协议下拉会自动出现，侧边栏其余部分不用改。

## 说明与限制

- 流式响应依赖侧边栏页面存活：关闭侧边栏会中断正在生成的回复（已生成的部分会保留在历史里）。
- 会话历史保存在本机 `chrome.storage.local`（约 10MB 上限内），不会上传到第三方。
- 消息按纯文本渲染（保留换行），未做 Markdown 渲染。
- 网页读取需要扩展被授予“在所有网站读取数据”的权限（`host_permissions: <all_urls>`）；Edge 内置页面（`edge://`、扩展商店等）无法读取，会给出提示。网页正文只取当前可见标签页的 `article` / `main` / `body` 纯文本，不注入页面、不修改页面。
- 图片截图需要扩展的“读取和更改所有网站上的数据”权限；对 Edge 内置页面截图同样会失败，会给出提示。
- 快捷键是页面内捕获的 keydown，不是系统级 `chrome.commands`：侧边栏作为扩展页面常驻，网页获得焦点时按 `Ctrl+Shift+Y` 也能触发截图（前提是该网页没有抢占同一快捷键）。
- 思考强度按 Anthropic 兼容端点的 `thinking` + `output_config.effort` 字段发送（仅 DeepSeek 协议支持）；不同模型对字段的支持可能有差异，如接口报错请把错误信息发给开发者。
- 模型名默认 `deepseek-v4.1-flash`（OpenAI 协议占位 `gpt-4o-mini`）；如果接口返回模型不支持或 404，在设置里改成账号可用的模型名即可。
- 记忆注入会把稳定卡片作为 `system`、当轮状态与相关条目作为附加文本块随请求发给 DeepSeek（这是“跨对话记得”的方式）；不想发就关闭「对话中注入记忆」或清空卡片。
- 缓存命中率由服务端 `usage` 算出（`cache_read_input_tokens / 总输入`，总输入 = `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`）。OpenAI 兼容协议下会把 `usage.prompt_tokens_details.cached_tokens`（或 DeepSeek 的 `prompt_cache_hit_tokens`）归一化为 `cache_read_input_tokens`，`prompt_tokens - cached` 作为 `input_tokens`。DeepSeek 的 Anthropic 兼容端点会忽略 `cache_control`，缓存位置不由扩展控制；这里只做“前缀稳定”（卡片进 system，动态记忆不进 system 也不进历史）让命中更容易发生。改动记忆卡片、切换模型或思考强度都可能降低命中率；首次请求通常显示 0% 或取决于服务端是否返回该字段。
- 记忆数据只存在本机 IndexedDB；卸载扩展、清除浏览器数据或换 profile 会丢失，可在记忆面板「数据」页导出 JSON 备份。
- 候选扫描是本地关键词规则（不是模型判断），漏扫或误扫可以在候选页忽略；只有「自动摘要」会额外调用模型并消耗 token。
- 自动摘要按轮次计数触发（所有会话累计），每轮只可能生成一条摘要，来源记为会话标题。
- 后续可扩展：划词提问（`contextMenus` / 右键菜单）、多标签页内容读取、Markdown 渲染、选中历史会话继续、模型下拉预设。
- 电台翻译需要 Chrome / Edge **116+**（offscreen document、sidePanel 与 `chrome.tabCapture.getMediaStreamId`）。侧边栏由点击工具栏图标打开（`action.onClicked` → `chrome.sidePanel.open`），**当前窗口的活动标签页**就是收音目标，因此要先在要翻译的标签页点扩展图标（图标不在工具栏时：点地址栏旁的「扩展」拼图菜单 → DeepSeek Edge Sidebar）授予 `activeTab` 权限，再在侧栏点顶栏无线电图标 → 「开始监听」。捕获中切换标签页不会自动换源；停止后在目标页重新开始即可。
- 视频/播客场景：活动标签页里是连续讲话的音频时，在面板顶部把切段模式切到「视频模式」，按需改「切段时长」（3–60 秒），再点「开始监听」。每到一个窗口边界就把该窗口的音频（连同上一窗口末尾约 2 秒的重叠音频）打包成一段 webm/opus 送给 Whisper 转写并翻译，段与段之间不依赖静音；转写请求附带上一段尾部文本作为 `prompt`（OpenAI 兼容的可选字段，本地 whisper-server 已支持；不支持该字段的服务端会忽略它），转写后把当前段开头与上一段结尾重复的词去掉（完全对齐至少 2 个词；错位重复取最长公共连续词片段：贴上一段结尾或当前段开头时 ≥2 词即删，两端都不贴时需 ≥5 词；整段都是重复内容则跳过不显示）；窗口切边产生的截断残词（字母后跟连字符的半词）会被清理；电平低于当前阈值的静音窗口直接跳过、不参与衔接。切换模式或改时长立即生效（未完成的当前片段会清空重来）。
- 会话与摘要（本轮新增）：字幕面板上方是会话栏（下拉选择 / 新建 / 改名 / 删除）与本会话提示词；历史消息与摘要存在本机 IndexedDB，捕获停止后仍可回看。默认策略是「摘要 + 最近 6 条」：收到新译文时若距上次摘要已有 ≥20 条完成的，或监听停止，就用当前 DeepSeek 模型对新增部分做一次增量摘要（≤200 字），翻译时把摘要与最近 N 条已完成的双语上下文发给模型；历史条数在设置里改（0–12），「不带摘要（省 token）」只发提示词 + 最近 N 条。摘要请求本身也会消耗少量 token；请求失败或没配 Key 时翻译不受影响，只是不留摘要。
- 插话纠错：监听中在字幕区下方的输入框里提问（Enter 发送）即可带上下文向模型纠错/确认；会立即打断当前正在翻译的那一句（不打断转写与切段），并把被打断的翻译放回队首，插话回答完成后自动重试，不显示失败。一次只允许一条插话在回答中；插话问答存进当前会话，切换会话时气泡随之切换，清空字幕时一并清掉；插话不计入翻译的「最近 N 条」上下文，也不参与摘要。翻译队列保留既有的上限保护（`MAX_QUEUE = 8`，满时丢弃最旧的作业）。
- DeepSeek 请求容错：插话打断或停止监听时，只要请求的 `signal` 已中止，无论响应体读取阶段抛出的错误名是什么（浏览器有时给的是 `TypeError: Failed to fetch` 而不是 `AbortError`），都一律按主动中止处理——不显示失败、被插话打断的翻译放回队首等插话回答完后重试，也不会触发重试或误报「不是合法 JSON」。遇网络瞬断、5xx/429、200 但响应体不是合法 JSON 或读取响应失败时自动重试一次（间隔 600ms）；4xx 与主动中止不重试。仍失败时错误文案会区分「DeepSeek 接口返回的不是合法 JSON」与「读取 DeepSeek 响应失败」，并带 HTTP 状态、Content-Type 与响应开头（最多 140 字），便于排查服务端到底返回了什么。
- 最大输出 tokens（推理预算）：电台设置「最大输出 tokens」控制翻译请求的 `max_tokens`，包含推理模型的思考 token，默认 8000、可调范围 256–32768（存储键 `radioMaxTokens`）。普通对话模型输出很短、用不到上限；推理型模型（如 `deepseek-flash`）思考较长时不会再被旧的 600/2000 固定额度卡住导致 `content` 为空。某次翻译 `content` 仍为空时会先尝试从 `reasoning_content` 提取结果，再从配置额度翻倍重试一次（不超过 32768）；到上限仍为空则报错并提示调大该设置或换用 `deepseek-chat`。插话请求的额度未改（500→1500 自动重试）。
- 连接测试：打开设置抽屉（齿轮）→ 最下方「测试连接（Whisper + DeepSeek）」。Whisper 走 `GET <转写地址前缀>/health`（默认 `http://127.0.0.1:8010/health`），只检查连通性与服务端报告的语言/模型，不发送音频；若服务端没有 `default_language` 字段会显示「未报告（服务端可能是旧版）」。DeepSeek 探测会发一条 `ping`（`max_tokens: 8`），显示「请求模型」与「响应模型」（响应里没有就显示「响应未带 model 字段」）——模型自己回答“我是谁”不可靠，所以这里看的是请求体与响应字段，不是让模型自报身份。
- 只能抓取普通网页 / 可注入页面的标签页；`edge://`、扩展页、商店等内置页面不能捕获。标签页必须正在发声，否则拿不到音频流。侧边栏页面自身被捕获时可能是静音的（音频在 offscreen 中播放）。
- 本地 Whisper 接口需要返回 `{"text": "..."}` 的 OpenAI 兼容格式；默认 `small` 是多语言模型（`*.en` 结尾的才是纯英文模型）。转写请求从 offscreen 发出，`host_permissions` 默认只覆盖 `127.0.0.1`、`localhost` 与 `api.deepseek.com`；若把 ASR 或 DeepSeek 地址改到别的主机，会弹出权限申请，拒绝则请求失败。视频模式附带的 `prompt` 字段是可选的：服务端不支持时忽略即可，不影响转写。
- 术语解读是「辅助理解」：10-code 在不同警局含义不同，翻译结果仅供参考，不能作为执法或行动依据；英语素材带美国警用术语解读；其他语言素材只做通用的 → 中文翻译，不套用术语表。

## 隐私与数据

- API Key、聊天会话历史、设置只保存在本机浏览器的 `chrome.storage.local`；记忆数据与电台/视频翻译的会话、消息、摘要只保存在本机 `IndexedDB`。
- 扩展没有任何统计或遥测。网络请求只会发往你在设置里配置的接口地址（默认 `https://api.deepseek.com`；切换到 OpenAI 兼容协议则为对应 Base URL），内容包含你的消息，以及（开启或触发时）记忆注入、当前网页正文与截图；自动摘要开启时会额外发送一条摘要请求。
- 密钥不写在代码里，由使用者自己在设置页填写；全部代码都在本仓库中，可直接审查。

## 许可证

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)：对除 Anthropic, PBC 及其关联方、代表其行为的人员，以及 Claude、Claude Code 等由其拥有或运营的产品、抓取器、训练/评估管线以外的任何人，按 MIT 风格授权——可以自由使用、修改、合并、发布、再分发和**商用**；Anthropic 及其关联方不获得任何许可。完整条款见 [LICENSE](LICENSE)，许可模板出自 [the-shop/mitnc](https://github.com/the-shop/mitnc)。

> 说明：由于排除了特定主体，按 OSI 的定义该许可属于**源码公开（source-available）**，并非 OSI 认证的开源许可；GitHub 会显示为 Other / 自定义许可。
