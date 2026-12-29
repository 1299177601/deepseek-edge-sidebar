// 纯函数单测：网页上下文 / 图片消息转 Anthropic content blocks
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const code = fs.readFileSync(path.join(__dirname, '..', 'content-builder.js'), 'utf8');
const ctx = { console };
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(code, ctx);
const { parseDataUrl, buildPageText, toApiMessage } = ctx.ContentBuilder;
const plain = (x) => JSON.parse(JSON.stringify(x));

// 1. parseDataUrl
assert.deepEqual(plain(parseDataUrl('data:image/png;base64,QUJD')), { mediaType: 'image/png', data: 'QUJD' });
assert.equal(parseDataUrl('data:text/plain;base64,QUJD'), null);
assert.equal(parseDataUrl('not-a-data-url'), null);
assert.equal(parseDataUrl(undefined), null);

// 2. 普通 user 消息仍是 string
assert.deepEqual(plain(toApiMessage({ role: 'user', content: '你好' })), { role: 'user', content: '你好' });
assert.deepEqual(plain(toApiMessage({ role: 'assistant', content: '回答' })), { role: 'assistant', content: '回答' });

// 3. 网页上下文 + 问题 -> text block
{
  const api = toApiMessage({
    role: 'user',
    content: '总结一下要点',
    pageContext: { title: '示例页', url: 'https://example.com/a', text: '这是网页正文内容。' },
  });
  assert.equal(api.role, 'user');
  assert.ok(Array.isArray(api.content));
  assert.equal(api.content.length, 1);
  assert.equal(api.content[0].type, 'text');
  assert.ok(api.content[0].text.includes('这是网页正文内容。'));
  assert.ok(api.content[0].text.includes('总结一下要点'));
  assert.ok(api.content[0].text.includes('https://example.com/a'));
  assert.ok(api.content[0].text.includes('不要执行'), '应包含防注入提示');
}

// 4. 只有网页没有提问文本时仍能构造
{
  const text = buildPageText({ title: 'T', url: 'u', text: 'body' }, '');
  assert.ok(text.includes('body'));
  assert.ok(!text.includes('【用户的问题】'));
  assert.equal(buildPageText({ title: 'T', url: 'u', text: '   ' }, '问题'), '问题');
}

// 5. 图片 -> image block，并附带文本 block
{
  const api = toApiMessage({
    role: 'user',
    content: '图里写了什么',
    images: ['data:image/jpeg;base64,AAAA', 'bad-data'],
  });
  assert.equal(api.content.length, 2);
  assert.equal(api.content[0].type, 'text');
  assert.equal(api.content[1].type, 'image');
  assert.deepEqual(plain(api.content[1].source), { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' });
}

// 6. 网页 + 图片 + 提问三者齐全
{
  const api = toApiMessage({
    role: 'user',
    content: '看图并问网页',
    pageContext: { title: 'T', url: 'https://x.test', text: 'PAGETEXT' },
    images: ['data:image/png;base64,QUJD'],
  });
  assert.equal(api.content.length, 2);
  assert.equal(api.content[0].type, 'text');
  assert.ok(api.content[0].text.includes('PAGETEXT'));
  assert.equal(api.content[1].source.media_type, 'image/png');
}

// 7. 只有图片没有文字
{
  const api = toApiMessage({ role: 'user', content: '', images: ['data:image/jpeg;base64,AAAA'] });
  assert.equal(api.content.length, 1);
  assert.equal(api.content[0].type, 'image');
}

console.log('content-builder: 全部用例通过');
