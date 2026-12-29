// 协议适配层单测：node test/providers.test.js
process.env.TZ = process.env.TZ || 'Asia/Shanghai';

const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const src = fs.readFileSync(path.join(__dirname, '..', 'providers.js'), 'utf8');
const ctx = { console };
vm.createContext(ctx);
vm.runInContext(src, ctx, { filename: 'providers.js' });

const Providers = ctx.Providers;
const plain = (v) => JSON.parse(JSON.stringify(v));
const { toOpenAIContent, normalizeOpenAIUsage } = Providers._internals;

// 1. 注册表
assert.equal(Providers.DEFAULT, 'deepseek-anthropic');
assert.equal(Providers.get('deepseek-anthropic').id, 'deepseek-anthropic');
assert.equal(Providers.get('openai').id, 'openai');
assert.equal(Providers.get('nope'), null);
assert.deepEqual(plain(Providers.ids()), ['deepseek-anthropic', 'openai']);
assert.equal(Providers.get('deepseek-anthropic').supportsEffort, true);
assert.equal(Providers.get('openai').supportsEffort, false);
console.log('PASS provider 注册表');

// 2. Anthropic 兼容 provider：URL 解析
const ds = Providers.get('deepseek-anthropic');
assert.equal(ds.resolveUrl(''), 'https://api.deepseek.com/anthropic/v1/messages');
assert.equal(ds.resolveUrl(undefined), 'https://api.deepseek.com/anthropic/v1/messages');
assert.equal(ds.resolveUrl('https://api.deepseek.com/anthropic'), 'https://api.deepseek.com/anthropic/v1/messages');
assert.equal(ds.resolveUrl('https://api.deepseek.com/anthropic/'), 'https://api.deepseek.com/anthropic/v1/messages');
assert.equal(ds.resolveUrl('https://api.deepseek.com/anthropic/v1'), 'https://api.deepseek.com/anthropic/v1/messages');
assert.equal(
  ds.resolveUrl('https://api.deepseek.com/anthropic/v1/messages'),
  'https://api.deepseek.com/anthropic/v1/messages'
);
assert.equal(ds.resolveUrl('https://mirror.example.com'), 'https://mirror.example.com/v1/messages');
assert.equal(ds.resolveUrl('https://mirror.example.com/claude/v1'), 'https://mirror.example.com/claude/v1/messages');
console.log('PASS Anthropic URL 解析');

// 3. Anthropic 兼容 provider：请求构造
{
  const messages = [{ role: 'user', content: '你好' }];
  const req = ds.buildRequest({
    apiKey: 'sk-test',
    baseUrl: 'https://api.deepseek.com/anthropic',
    model: '',
    messages,
    system: '稳定卡片',
    maxTokens: 0,
    stream: true,
    effort: 'off',
  });
  assert.equal(req.url, 'https://api.deepseek.com/anthropic/v1/messages');
  assert.equal(req.headers['x-api-key'], 'sk-test');
  assert.equal(req.headers['anthropic-version'], '2023-06-01');
  assert.equal(req.headers['Content-Type'], 'application/json');
  assert.equal(req.body.model, 'deepseek-v4.1-flash');
  assert.equal(req.body.max_tokens, 4096);
  assert.equal(req.body.stream, true);
  assert.equal(req.body.system, '稳定卡片');
  assert.deepEqual(plain(req.body.thinking), { type: 'disabled' });
  assert.equal(req.body.output_config, undefined);
  assert.equal(req.body.messages, messages, 'messages 应原样传给 Anthropic 协议');

  const reqHigh = ds.buildRequest({
    apiKey: 'sk-test',
    messages: [],
    maxTokens: 2048,
    stream: false,
    effort: 'max',
  });
  assert.equal(reqHigh.body.model, 'deepseek-v4.1-flash');
  assert.equal(reqHigh.body.max_tokens, 2048);
  assert.equal(reqHigh.body.stream, undefined, '非流式请求不应带 stream');
  assert.deepEqual(plain(reqHigh.body.thinking), { type: 'enabled' });
  assert.deepEqual(plain(reqHigh.body.output_config), { effort: 'max' });

  // 不传 effort（自动摘要场景）：不带 thinking / output_config
  const reqPlain = ds.buildRequest({ apiKey: 'k', messages: [], system: 's', maxTokens: 512 });
  assert.equal(reqPlain.body.thinking, undefined);
  assert.equal(reqPlain.body.output_config, undefined);

  // effort 传了未知值 → 回落到 high
  const reqBad = ds.buildRequest({ effort: 'turbo', messages: [] });
  assert.deepEqual(plain(reqBad.body.output_config), { effort: 'high' });
  console.log('PASS Anthropic 请求构造');
}

// 4. Anthropic 兼容 provider：SSE 事件归一化
{
  const ev = (e) => plain(ds.parseEvent(e));
  assert.deepEqual(
    ev({ type: 'message_start', message: { usage: { input_tokens: 10, cache_read_input_tokens: 0 } } }),
    [{ kind: 'usage', usage: { input_tokens: 10, cache_read_input_tokens: 0 } }]
  );
  assert.deepEqual(ev({ type: 'message_start', message: { usage: null } }), []);
  assert.deepEqual(ev({ type: 'message_start' }), []);
  assert.deepEqual(ev({ type: 'message_delta', usage: { output_tokens: 5 } }), [
    { kind: 'usage', usage: { output_tokens: 5 } },
  ]);
  assert.deepEqual(ev({ type: 'content_block_start', content_block: { type: 'text', text: '开始' } }), [
    { kind: 'text', text: '开始' },
  ]);
  assert.deepEqual(ev({ type: 'content_block_start', content_block: { type: 'text', text: '' } }), []);
  assert.deepEqual(ev({ type: 'content_block_start', content_block: { type: 'thinking', thinking: '想' } }), [
    { kind: 'thinking', text: '想' },
  ]);
  assert.deepEqual(ev({ type: 'content_block_delta', delta: { type: 'text_delta', text: '正文' } }), [
    { kind: 'text', text: '正文' },
  ]);
  assert.deepEqual(ev({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '思考' } }), [
    { kind: 'thinking', text: '思考' },
  ]);
  assert.deepEqual(ev({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{}' } }), []);
  assert.deepEqual(ev({ type: 'message_stop' }), []);
  assert.deepEqual(ev({ type: 'ping' }), []);
  assert.deepEqual(ev({ type: 'error', error: { message: '模型不可用' } }), [
    { kind: 'error', message: '模型不可用' },
  ]);
  assert.deepEqual(ev({ type: 'error', error: '字符串错误' }), [{ kind: 'error', message: '字符串错误' }]);
  assert.deepEqual(ev(null), []);
  console.log('PASS Anthropic SSE 事件归一化');
}

// 5. Anthropic 兼容 provider：非流式文本提取
{
  assert.equal(
    ds.extractTextFromResponse({
      content: [
        { type: 'thinking', thinking: '略' },
        { type: 'text', text: '摘要一' },
        { type: 'text', text: '摘要二' },
      ],
    }),
    '摘要一\n摘要二'
  );
  assert.equal(ds.extractTextFromResponse({ content: [] }), '');
  assert.equal(ds.extractTextFromResponse(null), '');
  assert.equal(ds.extractTextFromResponse({ error: { message: 'x' } }), '');
  console.log('PASS Anthropic 响应文本提取');
}

// 6. OpenAI 兼容 provider：URL 解析
const oa = Providers.get('openai');
assert.equal(oa.resolveUrl(''), 'https://api.openai.com/v1/chat/completions');
assert.equal(oa.resolveUrl('https://api.openai.com/v1'), 'https://api.openai.com/v1/chat/completions');
assert.equal(oa.resolveUrl('https://api.openai.com/v1/'), 'https://api.openai.com/v1/chat/completions');
assert.equal(oa.resolveUrl('https://api.openai.com'), 'https://api.openai.com/v1/chat/completions');
assert.equal(
  oa.resolveUrl('https://api.openai.com/v1/chat/completions'),
  'https://api.openai.com/v1/chat/completions'
);
assert.equal(
  oa.resolveUrl('https://api.deepseek.com'),
  'https://api.deepseek.com/v1/chat/completions'
);
console.log('PASS OpenAI URL 解析');

// 7. OpenAI 兼容 provider：请求构造（消息转换 + 头 + 字段）
{
  const req = oa.buildRequest({
    apiKey: 'sk-oai',
    baseUrl: 'https://api.openai.com/v1',
    model: '',
    system: '你是助手',
    messages: [
      { role: 'user', content: '纯文本' },
      {
        role: 'assistant',
        content: '',
        thinking: '不该发送',
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: '第一段' },
          { type: 'text', text: '第二段' },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: '看截图' },
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } },
        ],
      },
      { role: 'user', content: '   ' },
    ],
    maxTokens: 3000,
    stream: true,
    effort: 'high',
  });
  assert.equal(req.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(req.headers['Content-Type'], 'application/json');
  assert.equal(req.headers.Authorization, 'Bearer sk-oai');
  assert.equal(req.headers['x-api-key'], undefined);
  assert.equal(req.body.model, 'gpt-4o-mini');
  assert.equal(req.body.max_completion_tokens, 3000);
  assert.equal(req.body.max_tokens, undefined);
  assert.equal(req.body.stream, true);
  assert.deepEqual(plain(req.body.stream_options), { include_usage: true });
  // 不支持思考强度的协议不应发送 thinking / output_config / reasoning_effort
  assert.equal(req.body.thinking, undefined);
  assert.equal(req.body.output_config, undefined);
  assert.equal(req.body.reasoning_effort, undefined);

  assert.deepEqual(plain(req.body.messages), [
    { role: 'system', content: '你是助手' },
    { role: 'user', content: '纯文本' },
    { role: 'user', content: '第一段\n\n第二段' },
    {
      role: 'user',
      content: [
        { type: 'text', text: '看截图' },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } },
      ],
    },
  ]);

  // 非流式请求不带 stream / stream_options；模型名缺省值之外的占位
  const req2 = oa.buildRequest({ apiKey: 'k', model: 'gpt-4.1', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(req2.body.model, 'gpt-4.1');
  assert.equal(req2.body.stream, undefined);
  assert.equal(req2.body.stream_options, undefined);
  assert.equal(req2.body.max_completion_tokens, undefined);
  assert.deepEqual(plain(req2.body.messages), [{ role: 'user', content: 'hi' }]);
  console.log('PASS OpenAI 请求构造（消息转换 / 鉴权头 / 字段）');
}

// 8. OpenAI 兼容 provider：usage 归一化
{
  assert.deepEqual(
    plain(
      normalizeOpenAIUsage({
        prompt_tokens: 1000,
        completion_tokens: 50,
        prompt_tokens_details: { cached_tokens: 900 },
      })
    ),
    { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0, output_tokens: 50 }
  );
  // DeepSeek 的 OpenAI 兼容端点字段
  assert.deepEqual(
    plain(normalizeOpenAIUsage({ prompt_tokens: 1000, completion_tokens: 20, prompt_cache_hit_tokens: 800 })),
    { input_tokens: 200, cache_read_input_tokens: 800, cache_creation_input_tokens: 0, output_tokens: 20 }
  );
  // 没有缓存字段 → 全部是未命中
  assert.deepEqual(plain(normalizeOpenAIUsage({ prompt_tokens: 10, completion_tokens: 2 })), {
    input_tokens: 10,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 2,
  });
  // 命中量超过 prompt 时夹到 prompt（不能出现负数 input）
  const clamped = normalizeOpenAIUsage({ prompt_tokens: 100, cached_tokens: 0, prompt_tokens_details: { cached_tokens: 999 } });
  assert.equal(clamped.input_tokens, 0);
  assert.equal(clamped.cache_read_input_tokens, 100);
  assert.equal(normalizeOpenAIUsage(null), null);
  assert.equal(normalizeOpenAIUsage({}), null);
  assert.equal(normalizeOpenAIUsage({ prompt_tokens: 'x' }), null);
  console.log('PASS OpenAI usage 归一化（命中量 / DeepSeek 字段 / 边界）');
}

// 9. OpenAI 兼容 provider：SSE 事件归一化
{
  const ev = (e) => plain(oa.parseEvent(e));
  assert.deepEqual(
    ev({ choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] }),
    []
  );
  assert.deepEqual(ev({ choices: [{ index: 0, delta: { content: '你好' } }] }), [{ kind: 'text', text: '你好' }]);
  assert.deepEqual(
    ev({ choices: [{ index: 0, delta: { content: '正文', reasoning_content: '思考' } }] }),
    [
      { kind: 'text', text: '正文' },
      { kind: 'thinking', text: '思考' },
    ]
  );
  assert.deepEqual(ev({ choices: [{ delta: { reasoning: '别的字段名' } }] }), [
    { kind: 'thinking', text: '别的字段名' },
  ]);
  assert.deepEqual(ev({ choices: [{ delta: {} }] }), []);
  assert.deepEqual(ev({ choices: [] }), []);
  // 流式末尾 usage 块：choices 为空数组
  assert.deepEqual(
    ev({
      choices: [],
      usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 900 } },
    }),
    [
      {
        kind: 'usage',
        usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0, output_tokens: 50 },
      },
    ]
  );
  // finish_reason 但无内容 → 无事件（[DONE] 由 sse-parser 处理）
  assert.deepEqual(ev({ choices: [{ delta: {}, finish_reason: 'stop' }] }), []);
  assert.deepEqual(ev({ error: { message: 'invalid api key' } }), [{ kind: 'error', message: 'invalid api key' }]);
  assert.deepEqual(ev({ error: 'oops' }), [{ kind: 'error', message: 'oops' }]);
  assert.deepEqual(ev(null), []);
  console.log('PASS OpenAI SSE 事件归一化');
}

// 10. OpenAI 兼容 provider：非流式文本提取
{
  assert.equal(oa.extractTextFromResponse({ choices: [{ message: { role: 'assistant', content: ' 摘要 ' } }] }), '摘要');
  assert.equal(
    oa.extractTextFromResponse({
      choices: [{ message: { content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] } }],
    }),
    'a\nb'
  );
  assert.equal(oa.extractTextFromResponse({ choices: [] }), '');
  assert.equal(oa.extractTextFromResponse(null), '');
  assert.equal(oa.extractTextFromResponse({ error: { message: 'x' } }), '');
  console.log('PASS OpenAI 响应文本提取');
}

// 11. 内部转换函数直接测试
{
  assert.equal(toOpenAIContent('hello'), 'hello');
  assert.equal(toOpenAIContent([{ type: 'text', text: 'a' }, { type: 'text', text: '' }, { type: 'text', text: 'b' }]), 'a\n\nb');
  assert.equal(toOpenAIContent([{ type: 'image', source: { type: 'url', url: 'x' } }]), '', '非 base64 图片块被忽略');
  assert.equal(toOpenAIContent([]), '');
  assert.equal(toOpenAIContent(null), '');
  console.log('PASS 内容块转换边界');
}

console.log('\nproviders: 全部用例通过');
