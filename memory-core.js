// memory-core.js — 扩展内置轻量记忆的纯逻辑（无 DOM / 无存储依赖，可在 Node 里单测）
// 设计参考本机 dsh-puppet-memory（木偶记忆）：
//  - 三张卡（核心 / 行为规则 / 当前状态）+ 用户画像，卡片里的〔出处：…〕/｜来源：… 不注入、不计预算
//  - 记忆条目带类型与出处，同类型相近的条目就地替换（"能改就改"）
//  - 零模型规则扫描：从用户原话里扫出候选，必须人工确认才写进条目
//  - 自动摘要走对话模型，摘要写进 diary 条目
(() => {
  'use strict';

  const VERSION = 1;
  const CARD_KEYS = ['core', 'rules', 'state', 'profile'];
  const CARD_LABELS = { core: '核心记忆', rules: '行为规则', state: '当前状态', profile: '用户画像' };
  const CARD_LIMITS = { core: 600, rules: 800, state: 400, profile: 600 };
  const ENTRY_TYPES = ['fact', 'rule', 'preference', 'note', 'diary'];
  const ENTRY_LABELS = { fact: '事实', rule: '规则', preference: '偏好', note: '笔记', diary: '摘要' };
  const MAX_INJECT_CHARS = 3000;
  const MAX_ENTRY_CHARS = 4000;
  const MAX_ENTRIES = 1000;
  const MAX_CANDIDATES = 50;
  const RELATED_LIMIT = 3;
  const DEFAULT_SUMMARY_EVERY = 4;
  const SIMILAR_THRESHOLD = 0.7;

  // ---------------- 基础工具 ----------------

  function makeId(prefix) {
    return (prefix || 'm') + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function chars(text) {
    return Array.from(String(text == null ? '' : text)).length;
  }

  function clip(text, budget) {
    const arr = Array.from(String(text == null ? '' : text));
    if (!Number.isFinite(budget) || arr.length <= budget) return arr.join('');
    return arr.slice(0, Math.max(0, budget)).join('').trimEnd();
  }

  function fmtDate(ts) {
    const d = new Date(Number(ts) || Date.now());
    if (Number.isNaN(d.getTime())) return '';
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  // ---------------- 出处剥离（与木偶记忆 lib/cards.js 同规则） ----------------
  // 卡片里的出处只存在文件里，注入和字数预算都不算它。
  const BLOCK_RE = /〔(?:出处|来源)[：:][^〕]*〕/g;
  const TAIL_RE = /[｜|][ \t]*(?:出处|来源)[：:].*$/;
  const HAS_RE = /〔(?:出处|来源)[：:]|[｜|][ \t]*(?:出处|来源)[：:]/;

  function stripCardSources(text) {
    const raw = String(text == null ? '' : text);
    if (!raw || !HAS_RE.test(raw)) return raw;
    return raw
      .split('\n')
      .map((l) => l.replace(BLOCK_RE, '').replace(TAIL_RE, '').replace(/[ \t]+$/, ''))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  // ---------------- 状态与规范化 ----------------

  function createDefaultState() {
    return {
      version: VERSION,
      enabled: true,
      inject: true,
      autoCandidates: true,
      autoSummary: false,
      summaryEveryTurns: DEFAULT_SUMMARY_EVERY,
      cards: { core: '', rules: '', state: '', profile: '' },
      entries: [],
      candidates: [],
      stats: { turnCount: 0, lastSummaryAt: 0 },
    };
  }

  function normalizeCard(value) {
    return typeof value === 'string' ? value.replace(/\r\n/g, '\n') : '';
  }

  function normalizeEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const text = String(raw.text == null ? '' : raw.text).trim();
    if (!text) return null;
    if (!ENTRY_TYPES.includes(raw.type)) return null;
    const ts = Number(raw.createdAt) || Date.now();
    const tags = Array.isArray(raw.tags)
      ? raw.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 8)
      : [];
    return {
      id: typeof raw.id === 'string' && raw.id ? raw.id : makeId('e'),
      type: raw.type,
      text: clip(text, MAX_ENTRY_CHARS),
      tags,
      source: typeof raw.source === 'string' ? clip(raw.source.trim(), 200) : '',
      createdAt: ts,
      updatedAt: Number(raw.updatedAt) || ts,
      status: raw.status === 'voided' ? 'voided' : 'active',
    };
  }

  function normalizeCandidate(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const text = String(raw.text == null ? '' : raw.text).trim();
    if (!text) return null;
    const kind = ['fact', 'rule', 'preference', 'note'].includes(raw.kind) ? raw.kind : 'fact';
    return {
      id: typeof raw.id === 'string' && raw.id ? raw.id : makeId('c'),
      kind,
      text: clip(text, 300),
      reason: typeof raw.reason === 'string' ? raw.reason : '规则扫描（未过模型）',
      source: typeof raw.source === 'string' ? clip(raw.source.trim(), 200) : '',
      createdAt: Number(raw.createdAt) || Date.now(),
    };
  }

  function normalizeState(raw) {
    const base = createDefaultState();
    if (!raw || typeof raw !== 'object') return base;
    const out = base;
    out.enabled = raw.enabled !== false;
    out.inject = raw.inject !== false;
    out.autoCandidates = raw.autoCandidates !== false;
    out.autoSummary = raw.autoSummary === true;
    const every = Number(raw.summaryEveryTurns);
    out.summaryEveryTurns = Number.isFinite(every) ? Math.max(1, Math.min(20, Math.floor(every))) : DEFAULT_SUMMARY_EVERY;
    const cards = raw.cards && typeof raw.cards === 'object' ? raw.cards : {};
    for (const key of CARD_KEYS) out.cards[key] = normalizeCard(cards[key]);
    if (Array.isArray(raw.entries)) {
      const entries = [];
      for (const item of raw.entries) {
        const e = normalizeEntry(item);
        if (e) entries.push(e);
      }
      out.entries = entries.slice(-MAX_ENTRIES);
    }
    if (Array.isArray(raw.candidates)) {
      const seen = new Set();
      const cands = [];
      for (const item of raw.candidates) {
        const c = normalizeCandidate(item);
        if (!c || seen.has(c.id)) continue;
        seen.add(c.id);
        cands.push(c);
      }
      out.candidates = cands.slice(-MAX_CANDIDATES);
    }
    const stats = raw.stats && typeof raw.stats === 'object' ? raw.stats : {};
    out.stats = {
      turnCount: Math.max(0, Math.floor(Number(stats.turnCount) || 0)),
      lastSummaryAt: Math.max(0, Number(stats.lastSummaryAt) || 0),
    };
    return out;
  }

  // ---------------- 相似度与条目写入 ----------------

  function bigramSet(text) {
    const s = String(text || '')
      .toLowerCase()
      .replace(/[\s\p{P}\p{S}]+/gu, '');
    const out = new Set();
    if (!s) return out;
    const arr = Array.from(s);
    if (arr.length === 1) {
      out.add(arr[0]);
      return out;
    }
    for (let i = 0; i < arr.length - 1; i++) out.add(arr[i] + arr[i + 1]);
    return out;
  }

  function similarity(a, b) {
    const A = bigramSet(a);
    const B = bigramSet(b);
    if (!A.size || !B.size) return 0;
    let inter = 0;
    for (const x of A) if (B.has(x)) inter++;
    return inter / (A.size + B.size - inter);
  }

  // 同类型的旧条目与新内容高度相似时，就地替换（能改就改）
  function isSimilar(oldText, newText) {
    const a = String(oldText || '').trim();
    const b = String(newText || '').trim();
    if (!a || !b) return false;
    if (a === b) return true;
    const shorter = Array.from(a).length <= Array.from(b).length ? a : b;
    const longer = shorter === a ? b : a;
    if (Array.from(shorter).length >= 8 && longer.includes(shorter)) return true;
    return similarity(a, b) >= SIMILAR_THRESHOLD;
  }

  function makeEntry(input) {
    const opts = input || {};
    const ts = Number(opts.createdAt) || Date.now();
    return normalizeEntry({
      id: opts.id || makeId('e'),
      type: opts.type,
      text: opts.text,
      tags: opts.tags,
      source: opts.source,
      createdAt: ts,
      updatedAt: Number(opts.updatedAt) || ts,
      status: opts.status,
    });
  }

  /**
   * 新增或就地更新一条记忆条目。
   * 返回 { state, entry, replaced }；text 为空时 entry 为 null。
   */
  function addEntry(state, input) {
    const next = clone(normalizeState(state));
    const raw = input || {};
    const type = ENTRY_TYPES.includes(raw.type) ? raw.type : 'note';
    const text = clip(String(raw.text == null ? '' : raw.text).trim(), MAX_ENTRY_CHARS);
    if (!text) return { state: next, entry: null, replaced: false };
    const ts = Date.now();
    if (type !== 'diary') {
      const existing = next.entries.find((e) => e && e.status === 'active' && e.type === type && isSimilar(e.text, text));
      if (existing) {
        existing.text = text;
        existing.updatedAt = ts;
        if (typeof raw.source === 'string' && raw.source.trim()) existing.source = clip(raw.source.trim(), 200);
        if (Array.isArray(raw.tags) && raw.tags.length) {
          const merged = new Set([...(existing.tags || []), ...raw.tags.map((t) => String(t).trim()).filter(Boolean)]);
          existing.tags = [...merged].slice(0, 8);
        }
        return { state: next, entry: existing, replaced: true };
      }
    }
    const entry = makeEntry({
      type,
      text,
      tags: raw.tags,
      source: raw.source,
      createdAt: ts,
    });
    if (!entry) return { state: next, entry: null, replaced: false };
    next.entries.push(entry);
    if (next.entries.length > MAX_ENTRIES) next.entries.splice(0, next.entries.length - MAX_ENTRIES);
    return { state: next, entry, replaced: false };
  }

  function toggleEntry(state, id) {
    const next = clone(normalizeState(state));
    const entry = next.entries.find((e) => e.id === id);
    if (!entry) return { state: next, changed: false };
    entry.status = entry.status === 'voided' ? 'active' : 'voided';
    entry.updatedAt = Date.now();
    return { state: next, changed: true };
  }

  function deleteEntry(state, id) {
    const next = clone(normalizeState(state));
    const before = next.entries.length;
    next.entries = next.entries.filter((e) => e.id !== id);
    return { state: next, changed: next.entries.length !== before };
  }

  // ---------------- 规则扫描候选（零模型；必须人工确认） ----------------

  // 事实线索沿用木偶记忆的规则扫描词表
  const FACT_CUES = [
    '我喜欢', '我不吃', '我不太能吃', '我喝不了', '我吃不了', '我吃不惯', '我受不了', '我住在',
    '我一般', '我这里没', '我手机', '我朋友', '我父母', '我弟弟', '我叔叔', '我家', '我是个', '我自己是',
    '我叫', '我的名字是', '我讨厌', '我害怕', '我习惯',
  ];
  const EXPLICIT_CUES = ['记住', '记一下', '记下来', '别忘', '不要忘'];
  const RULE_CUES = [
    '以后都', '以后别', '以后不要', '以后要', '今后', '每次都要', '每次别', '每次不要',
    '永远不要', '永远别', '必须', '不许', '禁止', '不准', '别再', '不要总是', '不要每次都',
  ];
  // 明显不是「说自己的事实」的句子（小说/稿子/设定/转述），与木偶记忆一致一律跳过
  const SCAN_SKIP = /小说|设定|正文|稿子|公众号|第.{1,3}章|他说|她说/;
  const RULE_RE = /不要|不许|禁止|不准|不能|别(?:再|总|老|乱)|永远|必须|都得|以后(?:都|要|别|不要|不许)|每次(?:都)?要/;
  const PREF_RE = /我喜欢|我讨厌|我爱|我不喜欢|我爱吃|我爱喝|受不了|偏好/;

  /**
   * 从用户原话里扫出候选（不写记忆）。按句子切分；问句、小说/转述类跳过。
   * 返回 [{ kind, text, reason, source }]，最多 limit 条（默认 5）。
   */
  function scanCandidates(text, opts) {
    const s = String(text == null ? '' : text).trim();
    const out = [];
    if (s.length < 4 || s.length > 2000) return out;
    const max = Math.max(1, Math.min(10, Number(opts && opts.limit) || 5));
    const seen = new Set();
    const re = /[^。！？!?\n；;]+[。！？!?\n；;]?/g;
    let m;
    while ((m = re.exec(s)) !== null && out.length < max) {
      const rawPiece = m[0];
      if (/[?？]$/.test(rawPiece.trim())) continue;
      const t = rawPiece.replace(/[。！？!?\n；;]+$/, '').trim();
      if (t.length < 4 || t.length > 160) continue;
      if (SCAN_SKIP.test(t)) continue;
      const hitFact = FACT_CUES.some((c) => t.includes(c));
      const hitExplicit = EXPLICIT_CUES.some((c) => t.includes(c));
      const hitRule = RULE_CUES.some((c) => t.includes(c));
      if (!hitFact && !hitExplicit && !hitRule) continue;
      const key = t.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      let kind = 'fact';
      if (RULE_RE.test(t) || hitRule) kind = 'rule';
      else if (PREF_RE.test(t)) kind = 'preference';
      out.push({ kind, text: clip(t, 160), reason: '规则扫描（未过模型）', source: '' });
    }
    return out;
  }

  /** 把候选加入待确认池；同文本的待确认候选不重复添加。返回 { state, added } */
  function addCandidates(state, list, opts) {
    const next = clone(normalizeState(state));
    let added = 0;
    const existing = new Set(next.candidates.map((c) => c.text.toLowerCase()));
    for (const raw of Array.isArray(list) ? list : []) {
      if (next.candidates.length >= MAX_CANDIDATES) break;
      const c = normalizeCandidate({
        ...raw,
        source: (raw && raw.source) || (opts && opts.source) || '',
      });
      if (!c) continue;
      const key = c.text.toLowerCase();
      if (existing.has(key)) continue;
      existing.add(key);
      next.candidates.push(c);
      added++;
    }
    return { state: next, added };
  }

  /** 接受候选：写入对应类型条目（相近旧条目就地更新），并从候选池移除。 */
  function acceptCandidate(state, id) {
    const next = clone(normalizeState(state));
    const idx = next.candidates.findIndex((c) => c.id === id);
    if (idx === -1) return { state: next, accepted: false, entry: null, replaced: false };
    const cand = next.candidates[idx];
    next.candidates.splice(idx, 1);
    const type = ENTRY_TYPES.includes(cand.kind) ? cand.kind : 'fact';
    const res = addEntry(next, { type, text: cand.text, source: cand.source || '候选确认', tags: [] });
    return { state: res.state, accepted: true, entry: res.entry, replaced: res.replaced };
  }

  function rejectCandidate(state, id) {
    const next = clone(normalizeState(state));
    const before = next.candidates.length;
    next.candidates = next.candidates.filter((c) => c.id !== id);
    return { state: next, rejected: next.candidates.length !== before };
  }

  // ---------------- 检索与注入 ----------------

  function termsOf(query) {
    const s = String(query || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const out = new Set();
    if (!s) return out;
    for (const run of s.match(/[\u4e00-\u9fff]+/g) || []) {
      const arr = Array.from(run);
      if (arr.length === 1) out.add(arr[0]);
      else for (let i = 0; i < arr.length - 1; i++) out.add(arr[i] + arr[i + 1]);
    }
    for (const w of s.match(/[a-z0-9_]{2,}/g) || []) out.add(w);
    return out;
  }

  /** 按关键词覆盖率 + 近因挑出相关条目（只取 active）。 */
  function retrieve(state, query, opts) {
    const s = state && typeof state === 'object' ? state : { entries: [] };
    const entries = Array.isArray(s.entries) ? s.entries : [];
    const terms = termsOf(query);
    const limit = Math.max(1, Math.min(10, Number(opts && opts.limit) || RELATED_LIMIT));
    const nowMs = Number(opts && opts.nowMs) || Date.now();
    if (!terms.size) return [];
    const rows = [];
    for (const e of entries) {
      if (!e || e.status !== 'active') continue;
      const body = (String(e.text || '') + ' ' + (Array.isArray(e.tags) ? e.tags.join(' ') : '')).toLowerCase();
      let hits = 0;
      for (const t of terms) if (body.includes(t)) hits++;
      if (!hits) continue;
      const coverage = hits / terms.size;
      const ageDays = Math.max(0, (nowMs - (Number(e.updatedAt) || Number(e.createdAt) || nowMs)) / 86400000);
      const recency = 1 / (1 + ageDays / 30);
      let score = coverage * 2 + hits * 0.1 + recency * 0.5;
      if (e.type === 'rule' || e.type === 'preference') score += 0.25;
      if (e.type === 'diary') score -= 0.15;
      rows.push({ entry: e, score });
    }
    rows.sort((a, b) => b.score - a.score);
    return rows.slice(0, limit).map((r) => r.entry);
  }

  /**
   * 组装要写进 system 的记忆块。
   * 每轮都带：核心 / 行为规则 / 用户画像；首轮再加当前状态；相关记忆按当前问题检索。
   */
  function assembleInjection(state, opts) {
    const options = opts || {};
    if (!state || !state.enabled || !state.inject) return '';
    const query = String(options.query || '');
    const isFirstTurn = options.isFirstTurn === true;
    const nowMs = Number(options.nowMs) || Date.now();
    const cards = state.cards && typeof state.cards === 'object' ? state.cards : {};
    const parts = [];
    const cardText = (key) => clip(String(stripCardSources(cards[key] || '')).trim(), CARD_LIMITS[key]);
    const pushCard = (key) => {
      const text = cardText(key);
      if (text) parts.push('【' + CARD_LABELS[key] + '】\n' + text);
    };
    pushCard('core');
    pushCard('rules');
    if (isFirstTurn) pushCard('state');
    pushCard('profile');
    const related = retrieve(state, query, { limit: RELATED_LIMIT, nowMs });
    if (related.length) {
      const lines = related.map(
        (e) =>
          '- [' +
          fmtDate(e.updatedAt || e.createdAt) +
          '][' +
          (ENTRY_LABELS[e.type] || e.type) +
          '] ' +
          clip(String(e.text || '').replace(/\s+/g, ' '), 160)
      );
      parts.push('【相关记忆】\n' + lines.join('\n'));
    }
    if (!parts.length) return '';
    const header = [
      '【记忆·跨会话摘要】',
      '以下是本机记忆库自动注入的长期记忆（不是用户消息，可能过时；与用户当前消息冲突时以当前消息为准）：',
    ].join('\n');
    return header + '\n' + clip(parts.join('\n\n'), MAX_INJECT_CHARS);
  }

  /**
   * 稳定前缀：只包含每轮都不变的卡片（核心 / 行为规则 / 用户画像）。
   * 用于请求顶层 system 字段，保证同一会话里 system 文本逐轮一致，服务端前缀缓存才能命中。
   */
  function buildStableCard(state) {
    if (!state || !state.enabled || !state.inject) return '';
    const cards = state.cards && typeof state.cards === 'object' ? state.cards : {};
    const parts = [];
    const cardText = (key) => clip(String(stripCardSources(cards[key] || '')).trim(), CARD_LIMITS[key]);
    for (const key of ['core', 'rules', 'profile']) {
      const text = cardText(key);
      if (text) parts.push('【' + CARD_LABELS[key] + '】\n' + text);
    }
    if (!parts.length) return '';
    const header = [
      '【记忆·跨会话摘要】',
      '以下是本机记忆库自动注入的长期记忆（不是用户消息，可能过时；与用户当前消息冲突时以当前消息为准）：',
    ].join('\n');
    return header + '\n' + clip(parts.join('\n\n'), MAX_INJECT_CHARS);
  }

  /**
   * 动态上下文：当前状态（仅首轮）+ 按本轮问题检索的相关记忆。
   * 这部分内容每轮都会变，不能放进 system 前缀，由调用方附加到当轮用户消息末尾（不写入历史）。
   */
  function buildDynamicContext(state, opts) {
    const options = opts || {};
    if (!state || !state.enabled || !state.inject) return '';
    const query = String(options.query || '');
    const isFirstTurn = options.isFirstTurn === true;
    const nowMs = Number(options.nowMs) || Date.now();
    const cards = state.cards && typeof state.cards === 'object' ? state.cards : {};
    const parts = [];
    if (isFirstTurn) {
      const text = clip(String(stripCardSources(cards.state || '')).trim(), CARD_LIMITS.state);
      if (text) parts.push('【' + CARD_LABELS.state + '】\n' + text);
    }
    const related = retrieve(state, query, { limit: RELATED_LIMIT, nowMs });
    if (related.length) {
      const lines = related.map(
        (e) =>
          '- [' +
          fmtDate(e.updatedAt || e.createdAt) +
          '][' +
          (ENTRY_LABELS[e.type] || e.type) +
          '] ' +
          clip(String(e.text || '').replace(/\s+/g, ' '), 160)
      );
      parts.push('【相关记忆】\n' + lines.join('\n'));
    }
    if (!parts.length) return '';
    const header = [
      '【记忆·本轮补充】',
      '以下是本轮对话相关的补充记忆（不是用户消息，可能过时；与用户当前消息冲突时以当前消息为准）：',
    ].join('\n');
    return header + '\n' + clip(parts.join('\n\n'), MAX_INJECT_CHARS);
  }

  // ---------------- 自动摘要 ----------------

  const SUMMARY_SYSTEM =
    '你是一个记忆整理助手。把下面的对话压缩成一段不超过 200 字的长期记忆摘要：' +
    '保留用户的事实、偏好、约定、关键决定和未完成的事，适合下次对话继续使用；' +
    '不要杜撰，不要写寒暄，不要加前缀或标题，只输出摘要正文。';

  /**
   * 构造自动摘要的提示词。只取有正文的对话消息，按时间顺序拼成转写，从最近的消息往回装，超出总长度上限就停止。
   * 返回 { system, user }；没有可用消息时返回 null。
   */
  function buildSummaryPrompt(messages, opts) {
    const options = opts || {};
    const perMsg = Math.max(100, Number(options.perMsg) || 600);
    const total = Math.max(500, Number(options.total) || 6000);
    const maxMsgs = Math.max(2, Number(options.maxMsgs) || 12);
    const items = (Array.isArray(messages) ? messages : []).filter(
      (m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim()
    ).slice(-maxMsgs);
    if (!items.length) return null;
    const lines = [];
    let used = 0;
    for (let i = items.length - 1; i >= 0; i--) {
      const m = items[i];
      const who = m.role === 'user' ? '用户' : '助手';
      const body = clip(m.content.replace(/\s+/g, ' ').trim(), perMsg);
      const line = who + '：' + body;
      if (used + line.length > total && lines.length > 0) break;
      lines.unshift(line);
      used += line.length + 1;
    }
    if (!lines.length) return null;
    return {
      system: SUMMARY_SYSTEM,
      user: '请总结下面这段对话：\n\n' + lines.join('\n'),
    };
  }

  // ---------------- 导入导出 ----------------

  function exportMemory(state) {
    return JSON.stringify(
      { format: 'geek-memory', version: VERSION, exportedAt: new Date().toISOString(), state: normalizeState(state) },
      null,
      2
    );
  }

  function importMemory(text) {
    let data;
    try {
      data = JSON.parse(String(text));
    } catch (_) {
      throw new Error('导入失败：不是有效的 JSON');
    }
    const raw = data && data.state ? data.state : data;
    if (!raw || typeof raw !== 'object' || (!raw.cards && !Array.isArray(raw.entries))) {
      throw new Error('导入失败：不是本扩展导出的记忆文件');
    }
    return normalizeState(raw);
  }

  // ---------------- 统计 ----------------

  function counts(state) {
    const s = state || createDefaultState();
    let active = 0;
    let voided = 0;
    for (const e of Array.isArray(s.entries) ? s.entries : []) {
      if (e && e.status === 'voided') voided++;
      else if (e) active++;
    }
    return {
      active,
      voided,
      pending: Array.isArray(s.candidates) ? s.candidates.length : 0,
    };
  }

  globalThis.MemoryCore = {
    VERSION,
    CARD_KEYS,
    CARD_LABELS,
    CARD_LIMITS,
    ENTRY_TYPES,
    ENTRY_LABELS,
    MAX_INJECT_CHARS,
    DEFAULT_SUMMARY_EVERY,
    createDefaultState,
    normalizeState,
    stripCardSources,
    chars,
    clip,
    fmtDate,
    similarity,
    isSimilar,
    makeEntry,
    addEntry,
    toggleEntry,
    deleteEntry,
    scanCandidates,
    addCandidates,
    acceptCandidate,
    rejectCandidate,
    termsOf,
    retrieve,
    assembleInjection,
    buildStableCard,
    buildDynamicContext,
    buildSummaryPrompt,
    exportMemory,
    importMemory,
    counts,
  };
})();
