# 参与贡献 / Contributing

这个项目希望保持「纯 HTML / CSS / JS、无构建、零运行时依赖」。欢迎 issue 和 pull request，尤其是新的接口协议适配器（Gemini、OpenAI Responses API、其他兼容服务……）。

## 想加一个新协议？

所有协议都集中在 [`providers.js`](providers.js)。一个 provider 就是一组纯函数对象；注册进 `Providers.list` 之后，设置里的「接口协议」下拉会自动出现它，侧边栏其余部分不用改。

### 1. 实现 provider 对象

在 `providers.js` 里照现有的 `deepseek-anthropic` / `openai` 写一个对象，至少包含这些成员：

| 字段 | 说明 |
| --- | --- |
| `id` | 唯一字符串，如 `'gemini'`；会写进设置，定了就别改 |
| `label` | 设置里显示的名字，如 `'Google Gemini'` |
| `defaultBaseUrl` | 协议根地址（如 `https://generativelanguage.googleapis.com`） |
| `defaultModel` | 默认模型名（只是方便；用户始终可以手填其它模型名） |
| `supportsEffort` | 是否支持「思考强度」下拉；不支持就填 `false`，下拉会禁用 |
| `resolveUrl(baseUrl)` | 把用户填的 Base URL 补全成最终请求地址 |
| `buildRequest(opts)` | 返回 `{ url, headers, body }`；参数见下 |
| `parseEvent(evt)` | 把一个已经 `JSON.parse` 过的 SSE 事件变成统一事件数组 |
| `extractTextFromResponse(json)` | 从非流式响应（自动摘要用）里取纯文本 |

`buildRequest(opts)` 收到的 `opts`：

```js
{
  apiKey, baseUrl, model, maxTokens,
  messages,   // 聊天历史；内容是纯字符串或 Anthropic 风格 content blocks（text / image base64）
  system,     // 可选：稳定记忆卡片；OpenAI 协议应转成首条 system 消息
  effort,     // 可选：'off' | 'low' | 'high' | 'max'（只有 supportsEffort 为 true 时才会传）
  stream,     // true=流式；false/缺省=非流式（自动摘要）
}
```

`parseEvent(evt)` 返回**统一事件**数组（可以是空数组）：

```js
{ kind: 'text', text: '...' }          // 可见正文增量
{ kind: 'thinking', text: '...' }      // 思考过程 / 推理内容增量
{ kind: 'usage', usage: { ... } }      // token 用量，字段见下
{ kind: 'error', message: '...' }      // 接口错误
```

**usage 统一字段**沿用 Anthropic 风格；缓存命中率由侧边栏统一计算：
`cache_read_input_tokens / (input_tokens + cache_read_input_tokens + cache_creation_input_tokens)`。

```js
{
  input_tokens: 1000,               // 未命中缓存的输入
  cache_read_input_tokens: 900,     // 命中缓存的输入
  cache_creation_input_tokens: 0,   // 创建缓存（没有就填 0）
  output_tokens: 33
}
```

各家字段在 provider 里换算，例如 OpenAI 兼容的 `usage`：

```js
const cached = (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || u.prompt_cache_hit_tokens || 0;
{
  input_tokens: Math.max(0, u.prompt_tokens - cached),
  cache_read_input_tokens: Math.min(cached, u.prompt_tokens),
  cache_creation_input_tokens: 0,
  output_tokens: u.completion_tokens,
}
```

### 2. 注册

把对象加进文件末尾的 `Providers.list` 数组即可。`sidepanel.js` / `sidepanel.html` 不用改，设置弹窗的协议下拉与 Base URL 提示会自动更新。

### 3. 加单测

在 `test/providers.test.js` 里为你的 provider 加用例：URL 补全、请求头与请求体、SSE 事件归一化、usage 归一化、非流式文本提取。测试不需要真实 API Key。

### 4. 跑测试

```bash
node test/sse-parser.test.js
node test/content-builder.test.js
node test/memory-core.test.js
node test/providers.test.js
node --check providers.js
node --check sidepanel.js
node test/edge-cdp.test.mjs    # 可选：无头 Edge 加载扩展跑端到端冒烟（mock fetch，不耗真实额度）
```

`test/edge-cdp.test.mjs` 默认使用 `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`，可通过 `EDGE_PATH` 环境变量指定其他路径。

## 其他类型的贡献

- **修 bug**：附最小复现步骤和实际 / 预期结果；如果影响请求格式或界面，同步更新单测、E2E 断言与 README。
- **文档**：安装步骤、说明文字、翻译、示例。
- **界面**：保持零依赖、无构建；主界面样式放 `sidepanel.css`，记忆面板在 `memory-ui.js`；深浅色都要看一眼。

## 代码约定

- 纯 HTML / CSS / JS，无构建工具、无 npm 运行时依赖；只用浏览器标准 API 和 `chrome.*`。
- 模块用 IIFE 挂到 `globalThis.XXX`（例如 `ContentBuilder`、`Providers`、`MemoryCore`），便于用 `node:vm` 做单测。
- 2 空格缩进、单引号、小函数 + 注释说明「为什么」。
- 用户可见文案用中文，界面克制；不要引入外部字体、CDN 或统计脚本。
- 提交前确认 `git status` 里没有 API Key、个人数据或本地 profile。

## 提交 PR

说明：新增/改了什么、在哪些协议与模型上测过、哪些能力暂不支持（例如不支持图片输入或思考强度）、已知限制。项目使用 MITNC-1.0（见 [`LICENSE`](LICENSE)），提交即表示同意以同一许可发布。
