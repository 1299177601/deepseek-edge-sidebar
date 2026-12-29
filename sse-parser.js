// 极简 SSE 解析器：把文本分片解析成事件对象，兼容任意分块边界（含一行被拆到两个分块里）。
// 不依赖 DOM，可在浏览器扩展与 Node 测试中复用。
(function (global) {
  'use strict';

  function createSseParser(onEvent) {
    let buffer = '';

    function handleLine(rawLine) {
      let line = rawLine;
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (!line || line.startsWith(':')) return;
      if (!line.startsWith('data:')) return;

      const data = line.slice(5).trim();
      if (!data) return;

      if (data === '[DONE]') {
        onEvent({ type: '__done__' });
        return;
      }

      let event;
      try {
        event = JSON.parse(data);
      } catch (_) {
        // 不完整的 JSON 直接跳过
        return;
      }
      if (event && typeof event === 'object') onEvent(event);
    }

    function feed(chunk) {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        handleLine(line);
      }
    }

    function flush() {
      if (buffer) {
        const rest = buffer;
        buffer = '';
        handleLine(rest);
      }
    }

    return { feed, flush };
  }

  global.createSseParser = createSseParser;
})(typeof window !== 'undefined' ? window : globalThis);
