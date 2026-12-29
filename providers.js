// 接口协议适配层：把各家 API 的请求构造、SSE 事件解析、usage 归一化关在一个 provider 里。
// 侧边栏主文件只认统一事件（text / thinking / usage / error），新增协议时写一个 provider 并注册到 list。
// 不依赖 DOM，可在浏览器扩展与 Node 测试中复用。
//
// 约定（写新 provider 时照抄）：
//   id                 稳定的短 id，会写进 chrome.storage.local 的配置键
//   label              设置页展示名
//   defaultBaseUrl     默认接口根地址（可填到 /v1 或完整路径，resolveUrl 负责兜底）
//   defaultModel       默认模型名（仅作输入框占位/缺省值，不保证账号可用）
//   supportsEffort     是否支持「思考强度」下拉（off/low/high/max）
//   resolveUrl(base)   把用户填的 Base URL 解析成最终请求地址
//   buildRequest(opts) opts: { apiKey, baseUrl, model, messages, system, maxTokens, effort, stream }
//                       返回 { url, headers, body }；messages 是内部规范格式（Anthropic 风格 content blocks：
//                       {type:'text',text} / {type:'image', source:{type:'base64', media_type, data}}）
//   parseEvent(evt)    输入一个 SSE JSON 事件，返回统一事件数组：
//                       {kind:'text', text} | {kind:'thinking', text} | {kind:'usage', usage} | {kind:'error', message}
//                       usage 用 Anthropic 风格字段：input_tokens（不含命中部分）、cache_read_input_tokens（命中）、
//                       cache_creation_input_tokens、output_tokens
//   extractTextFromResponse(json)  非流式响应里提取文本（自动摘要等场景用）
(function (global) {
  'use strict';

  const EFFORT_VALUES = ['low', 'high', 'max'];

  function str(v) {
    return typeof v === 'string' ? v : '';
  }

  function trimBase(baseUrl) {
    return str(baseUrl).trim().replace(/\/+$/, '');
  }

  function num(v) {
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  }

  function errorMessage(evt) {
    if (!evt) return '接口返回错误';
    if (typeof evt.error === 'string') return evt.error;
    if (evt.error && typeof evt.error.message === 'string') return evt.error.message;
    return '接口返回错误';
  }

  // ---------------- DeepSeek（Anthropic 兼容） ----------------

  const deepseekAnthropic = {
    id: 'deepseek-anthropic',
    label: 'DeepSeek（Anthropic 兼容）',
    defaultBaseUrl: 'https://api.deepseek.com/anthropic',
    defaultModel: 'deepseek-v4.1-flash',
    supportsEffort: true,

    resolveUrl(baseUrl) {
      let b = trimBase(baseUrl) || 'https://api.deepseek.com/anthropic';
      if (/\/messages$/.test(b)) return b;
      if (/\/v\d+$/.test(b)) return b + '/messages';
      return b + '/v1/messages';
    },

    buildRequest(opts) {
      const o = opts || {};
      const body = {
        model: str(o.model).trim() || 'deepseek-v4.1-flash',
        max_tokens: Number(o.maxTokens) > 0 ? Math.floor(Number(o.maxTokens)) : 4096,
      };
      if (o.stream) body.stream = true;
      body.messages = Array.isArray(o.messages) ? o.messages : [];
      if (o.system) body.system = o.system;
      if (o.effort !== undefined && o.effort !== null) {
        if (o.effort === 'off') {
          body.thinking = { type: 'disabled' };
        } else {
          body.thinking = { type: 'enabled' };
          body.output_config = { effort: EFFORT_VALUES.includes(o.effort) ? o.effort : 'high' };
        }
      }
      return {
        url: this.resolveUrl(o.baseUrl),
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': str(o.apiKey),
          'anthropic-version': '2023-06-01',
        },
        body,
      };
    },

    parseEvent(evt) {
      if (!evt || typeof evt !== 'object') return [];
      if (evt.type === 'error') return [{ kind: 'error', message: errorMessage(evt) }];
      const out = [];
      switch (evt.type) {
        case 'message_start': {
          if (evt.message && evt.message.usage && typeof evt.message.usage === 'object') {
            out.push({ kind: 'usage', usage: evt.message.usage });
          }
          break;
        }
        case 'message_delta': {
          if (evt.usage && typeof evt.usage === 'object') out.push({ kind: 'usage', usage: evt.usage });
          break;
        }
        case 'content_block_start': {
          const block = evt.content_block;
          if (block && block.type === 'text' && typeof block.text === 'string' && block.text) {
            out.push({ kind: 'text', text: block.text });
          }
          if (block && block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
            out.push({ kind: 'thinking', text: block.thinking });
          }
          break;
        }
        case 'content_block_delta': {
          const delta = evt.delta;
          if (!delta) break;
          if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
            out.push({ kind: 'text', text: delta.text });
          } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
            out.push({ kind: 'thinking', text: delta.thinking });
          }
          break;
        }
        default:
          break;
      }
      return out;
    },

    extractTextFromResponse(json) {
      if (!json || !Array.isArray(json.content)) return '';
      return json.content
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n')
        .trim();
    },
  };

  // ---------------- OpenAI 兼容（ChatGPT 等） ----------------

  // 内部规范内容块 → OpenAI Chat Completions 的 content：
  // 纯文本合并成字符串（兼容第三方只认字符串的实现）；含图片时用数组 + image_url(data URL)。
  function toOpenAIContent(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    const parts = [];
    let hasImage = false;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && typeof block.text === 'string') {
        parts.push({ type: 'text', text: block.text });
      } else if (block.type === 'image' && block.source && block.source.type === 'base64') {
        hasImage = true;
        const mediaType = str(block.source.media_type) || 'image/png';
        parts.push({
          type: 'image_url',
          image_url: { url: 'data:' + mediaType + ';base64,' + str(block.source.data) },
        });
      }
    }
    if (!hasImage) {
      return parts
        .map((p) => p.text)
        .filter((t) => t)
        .join('\n\n');
    }
    return parts;
  }

  function toOpenAIMessages(internalMessages, system) {
    const out = [];
    if (system) out.push({ role: 'system', content: system });
    const list = Array.isArray(internalMessages) ? internalMessages : [];
    for (const m of list) {
      if (!m || typeof m !== 'object') continue;
      const role = m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user';
      const content = toOpenAIContent(m.content);
      if (!content) continue;
      if (typeof content === 'string' && !content.trim()) continue;
      out.push({ role, content });
    }
    return out;
  }

  // OpenAI usage → Anthropic 风格规范 usage：
  // prompt_tokens 是总输入（含缓存命中），命中量在 prompt_tokens_details.cached_tokens
  // （DeepSeek 的 OpenAI 兼容端点用 prompt_cache_hit_tokens）。
  function normalizeOpenAIUsage(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const prompt = num(raw.prompt_tokens);
    const completion = num(raw.completion_tokens);
    let cached = num(raw.prompt_tokens_details && raw.prompt_tokens_details.cached_tokens);
    if (cached === null) cached = num(raw.prompt_cache_hit_tokens);
    if (cached === null) cached = 0;
    if (prompt === null && completion === null) return null;
    const promptTokens = prompt === null ? 0 : Math.max(0, prompt);
    const hit = Math.max(0, Math.min(cached, promptTokens));
    return {
      input_tokens: promptTokens - hit,
      cache_read_input_tokens: hit,
      cache_creation_input_tokens: 0,
      output_tokens: completion === null ? 0 : Math.max(0, completion),
    };
  }

  const openai = {
    id: 'openai',
    label: 'OpenAI 兼容（ChatGPT 等）',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    supportsEffort: false,

    resolveUrl(baseUrl) {
      let b = trimBase(baseUrl) || 'https://api.openai.com/v1';
      if (/\/chat\/completions$/.test(b)) return b;
      if (/\/v\d+$/.test(b)) return b + '/chat/completions';
      return b + '/v1/chat/completions';
    },

    buildRequest(opts) {
      const o = opts || {};
      const body = {
        model: str(o.model).trim() || 'gpt-4o-mini',
        messages: toOpenAIMessages(o.messages, o.system),
      };
      if (o.stream) {
        body.stream = true;
        // 很多 OpenAI 兼容端点默认不在流式响应里带 usage，显式要求末尾补一个空 choices 的 usage 块
        body.stream_options = { include_usage: true };
      }
      if (Number(o.maxTokens) > 0) body.max_completion_tokens = Math.floor(Number(o.maxTokens));
      return {
        url: this.resolveUrl(o.baseUrl),
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + str(o.apiKey),
        },
        body,
      };
    },

    parseEvent(evt) {
      if (!evt || typeof evt !== 'object') return [];
      if (evt.error) return [{ kind: 'error', message: errorMessage(evt) }];
      const out = [];
      const choice = Array.isArray(evt.choices) && evt.choices.length ? evt.choices[0] : null;
      const delta = choice && choice.delta && typeof choice.delta === 'object' ? choice.delta : null;
      if (delta) {
        if (typeof delta.content === 'string' && delta.content) {
          out.push({ kind: 'text', text: delta.content });
        }
        const reasoning =
          typeof delta.reasoning_content === 'string'
            ? delta.reasoning_content
            : typeof delta.reasoning === 'string'
              ? delta.reasoning
              : '';
        if (reasoning) out.push({ kind: 'thinking', text: reasoning });
      }
      if (evt.usage && typeof evt.usage === 'object') {
        const usage = normalizeOpenAIUsage(evt.usage);
        if (usage) out.push({ kind: 'usage', usage });
      }
      return out;
    },

    extractTextFromResponse(json) {
      if (!json || !Array.isArray(json.choices) || !json.choices.length) return '';
      const choice = json.choices[0];
      const msg = choice && choice.message;
      if (!msg) return '';
      if (typeof msg.content === 'string') return msg.content.trim();
      if (Array.isArray(msg.content)) {
        return msg.content
          .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text)
          .join('\n')
          .trim();
      }
      return '';
    },
  };

  // ---------------- 注册表 ----------------

  const list = [deepseekAnthropic, openai];
  const DEFAULT_PROVIDER_ID = 'deepseek-anthropic';

  function get(id) {
    return list.find((p) => p.id === id) || null;
  }

  function ids() {
    return list.map((p) => p.id);
  }

  global.Providers = {
    DEFAULT: DEFAULT_PROVIDER_ID,
    list,
    get,
    ids,
    // 导出内部转换函数，方便单测与后续 provider 复用
    _internals: { toOpenAIContent, toOpenAIMessages, normalizeOpenAIUsage, trimBase },
  };
})(typeof window !== 'undefined' ? window : globalThis);
