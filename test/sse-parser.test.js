// 运行：node test/sse-parser.test.js
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadParser() {
  const code = fs.readFileSync(path.join(__dirname, '..', 'sse-parser.js'), 'utf8');
  const sandbox = {};
  vm.runInNewContext(code, sandbox);
  return sandbox.createSseParser;
}

const createSseParser = loadParser();

function makeCollector() {
  const events = [];
  const parser = createSseParser((evt) => events.push(evt));
  return { events, parser };
}

// 1. 完整 Anthropic 风格流，按不同字节分块喂入（覆盖一行被拆开、UTF-8 多字节被拆开）
{
  const sse = [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"msg_1","role":"assistant","content":[]}}',
    '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    '',
    'event: ping',
    'data: {"type":"ping"}',
    '',
    ': keep-alive comment',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好，"}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"世界！😀"}}',
    '',
    'event: content_block_stop',
    'data: {"type":"content_block_stop","index":0}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
    'data: [DONE]',
    '',
    '',
  ].join('\n');

  const bytes = Buffer.from(sse, 'utf8');
  for (const chunkSize of [1, 3, 7, 64, bytes.length]) {
    const { events, parser } = makeCollector();
    const decoder = new TextDecoder('utf-8');
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const chunk = bytes.subarray(i, i + chunkSize);
      parser.feed(decoder.decode(chunk, { stream: true }));
    }
    parser.feed(decoder.decode());
    parser.flush();

    let text = '';
    let sawDone = false;
    let stopTypes = [];
    for (const evt of events) {
      if (evt.type === '__done__') {
        sawDone = true;
        continue;
      }
      stopTypes.push(evt.type);
      if (evt.type === 'content_block_start' && evt.content_block?.type === 'text') {
        text += evt.content_block.text || '';
      }
      if (evt.type === 'content_block_delta' && evt.delta?.type === 'text_delta') {
        text += evt.delta.text;
      }
    }
    assert.equal(text, '你好，世界！😀', `chunkSize=${chunkSize} 时拼接结果错误`);
    assert.equal(sawDone, true, '应识别 [DONE]');
    assert.deepEqual(stopTypes, [
      'message_start',
      'content_block_start',
      'ping',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ]);
  }
}

// 2. CRLF 行尾
{
  const { events, parser } = makeCollector();
  parser.feed('event: content_block_delta\r\n');
  parser.feed('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\r\n\r\n');
  parser.flush();
  assert.equal(events.length, 1);
  assert.equal(events[0].delta.text, 'hi');
}

// 3. 最后一行没有换行结尾，靠 flush 收尾
{
  const { events, parser } = makeCollector();
  parser.feed('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"尾巴"}}');
  assert.equal(events.length, 0);
  parser.flush();
  assert.equal(events.length, 1);
  assert.equal(events[0].delta.text, '尾巴');
}

// 4. 坏 JSON / 空 data 不抛异常
{
  const { events, parser } = makeCollector();
  parser.feed('data: {not json}\n');
  parser.feed('data:\n');
  parser.feed('data:   \n');
  parser.feed('event: message_stop\n');
  parser.flush();
  assert.equal(events.length, 0);
}

// 5. error 事件原样交给上层
{
  const { events, parser } = makeCollector();
  parser.feed('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n');
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'error');
  assert.equal(events[0].error.message, 'Overloaded');
}

console.log('sse-parser: 全部用例通过');
