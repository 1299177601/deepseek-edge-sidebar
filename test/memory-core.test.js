// 纯函数单测：扩展内置轻量记忆的核心逻辑（memory-core.js）
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const code = fs.readFileSync(path.join(__dirname, '..', 'memory-core.js'), 'utf8');
const ctx = { console };
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(code, ctx);
const M = ctx.MemoryCore;
// vm 跨 realm 对象原型不同，统一转成普通 JSON 再比较
const plain = (x) => JSON.parse(JSON.stringify(x));
const deepEq = (a, b, msg) => assert["deepEqual"](plain(a), plain(b), msg);

// 1. 默认状态
{
  const s = M.createDefaultState();
  assert.equal(s.version, 1);
  assert.equal(s.enabled, true);
  assert.equal(s.inject, true);
  assert.equal(s.autoCandidates, true);
  assert.equal(s.autoSummary, false);
  assert.equal(s.summaryEveryTurns, 4);
  deepEq(s.cards, { core: '', rules: '', state: '', profile: '' });
  deepEq(s.entries, []);
  deepEq(s.candidates, []);
}

// 2. normalizeState 容错
{
  deepEq(M.normalizeState(null), M.createDefaultState());
  const s = M.normalizeState({
    inject: false,
    autoSummary: 'yes',
    summaryEveryTurns: 999,
    cards: { core: 123, rules: '规则\r\n第二行' },
    entries: [{ type: 'fact', text: '有效事实' }, { type: 'bogus', text: '非法类型' }, { type: 'note', text: '' }],
    candidates: [{ kind: 'rule', text: '候选一' }, { kind: 'rule', text: '' }],
    stats: { turnCount: -3, lastSummaryAt: 'x' },
  });
  assert.equal(s.inject, false);
  assert.equal(s.autoSummary, false, '非 true 一律关闭');
  assert.equal(s.summaryEveryTurns, 20, '夹到 1~20');
  assert.equal(s.cards.core, '', '非字符串卡片归空');
  assert.equal(s.cards.rules, '规则\n第二行', '统一换行');
  assert.equal(s.entries.length, 1);
  assert.equal(s.entries[0].status, 'active');
  assert.equal(s.candidates.length, 1);
  assert.equal(s.candidates[0].kind, 'rule');
  assert.equal(s.stats.turnCount, 0);
  assert.equal(s.stats.lastSummaryAt, 0);
}

// 3. 卡片出处剥离（与木偶记忆同规则）
{
  assert.equal(M.stripCardSources('张三〔出处：2026-01-01〕'), '张三');
  assert.equal(M.stripCardSources('喜欢咖啡｜来源：聊天记录'), '喜欢咖啡');
  assert.equal(M.stripCardSources('来源：无出处前缀不算'), '来源：无出处前缀不算');
  const multi = M.stripCardSources('第一行〔出处：a〕\n第二行 | 来源: b\n第三行');
  assert.equal(multi, '第一行\n第二行\n第三行');
  assert.equal(M.chars('甲😀乙'), 3);
}

// 4. addEntry：新增 / 相近替换 / 不跨类型 / diary 不去重
{
  let s = M.createDefaultState();
  const r1 = M.addEntry(s, { type: 'fact', text: '我不吃香菜', source: '手动', tags: ['饮食'] });
  assert.ok(r1.entry && r1.entry.id);
  assert.equal(r1.replaced, false);
  s = r1.state;
  assert.equal(s.entries.length, 1);
  assert.equal(s.entries[0].tags[0], '饮食');

  // 同类型相近 → 就地替换
  const longA = '我喜欢每天早上喝一杯拿铁咖啡';
  const longB = '我喜欢每天早上喝一杯拿铁咖啡加燕麦奶';
  s = M.addEntry(s, { type: 'preference', text: longA, tags: ['咖啡'] }).state;
  const r2 = M.addEntry(s, { type: 'preference', text: longB, tags: ['早上'], source: '更新' });
  assert.equal(r2.replaced, true);
  s = r2.state;
  const pref = s.entries.filter((e) => e.type === 'preference');
  assert.equal(pref.length, 1, '相似的同类型条目应就地替换');
  assert.equal(pref[0].text, longB);
  assert.equal(pref[0].source, '更新');
  assert.ok(pref[0].tags.includes('咖啡') && pref[0].tags.includes('早上'), '标签合并');

  // 不同类型不替换
  const r3 = M.addEntry(s, { type: 'note', text: longB });
  assert.equal(r3.replaced, false);
  s = r3.state;
  assert.equal(s.entries.filter((e) => e.text === longB).length, 2);

  // diary 不去重
  s = M.addEntry(s, { type: 'diary', text: '这是一段摘要' }).state;
  s = M.addEntry(s, { type: 'diary', text: '这是一段摘要' }).state;
  assert.equal(s.entries.filter((e) => e.type === 'diary').length, 2);

  // 空文本
  const r4 = M.addEntry(s, { type: 'fact', text: '   ' });
  assert.equal(r4.entry, null);

  // 短文本包含不算相近（低于阈值）
  assert.equal(M.isSimilar('我爱猫', '我爱猫猫'), false);
  assert.equal(M.isSimilar(longA, longB), true);
}

// 5. scanCandidates：规则扫描
{
  const pref = M.scanCandidates('记住我喜欢喝拿铁');
  assert.equal(pref.length, 1);
  assert.equal(pref[0].kind, 'preference');
  assert.equal(pref[0].text, '记住我喜欢喝拿铁');

  const rule = M.scanCandidates('以后不要再提醒我喝水');
  assert.equal(rule.length, 1);
  assert.equal(rule[0].kind, 'rule');

  const fact = M.scanCandidates('我不吃香菜');
  assert.equal(fact.length, 1);
  assert.equal(fact[0].kind, 'fact');

  deepEq(M.scanCandidates('今天天气怎么样？'), [], '无线索不扫');
  deepEq(M.scanCandidates('我是不是应该记住这个？'), [], '问句跳过');
  deepEq(M.scanCandidates('他说我喜欢吃辣'), [], '转述/小说类跳过');

  const multi = M.scanCandidates('我喜欢喝拿铁。我住在杭州。我讨厌熬夜。', { limit: 2 });
  assert.equal(multi.length, 2, 'limit 生效');
  assert.ok(multi[0].text.length <= 160);
}

// 6. addCandidates 去重 + accept / reject
{
  let s = M.createDefaultState();
  const list = M.scanCandidates('我喜欢喝拿铁。我不吃香菜。');
  const added = M.addCandidates(s, list, { source: '测试会话' });
  assert.equal(added.added, 2);
  s = added.state;
  assert.equal(s.candidates.length, 2);
  assert.equal(s.candidates[0].source, '测试会话');

  const again = M.addCandidates(s, list, { source: '测试会话' });
  assert.equal(again.added, 0, '同文本候选不重复添加');

  const candId = s.candidates[0].id;
  const acc = M.acceptCandidate(s, candId);
  assert.equal(acc.accepted, true);
  s = acc.state;
  assert.equal(s.candidates.length, 1);
  assert.equal(s.entries.length, 1);
  assert.equal(s.entries[0].text, list[0].text);
  assert.equal(s.entries[0].type, list[0].kind);

  const accAgain = M.acceptCandidate(s, candId);
  assert.equal(accAgain.accepted, false);

  const rej = M.rejectCandidate(s, s.candidates[0].id);
  assert.equal(rej.rejected, true);
  assert.equal(rej.state.candidates.length, 0);
  assert.equal(rej.state.entries.length, 1, '拒绝不写条目');
}

// 7. toggle / delete 条目
{
  let s = M.addEntry(M.createDefaultState(), { type: 'fact', text: '我住在杭州西湖边' }).state;
  const id = s.entries[0].id;
  let r = M.toggleEntry(s, id);
  assert.equal(r.changed, true);
  assert.equal(r.state.entries[0].status, 'voided');
  r = M.toggleEntry(r.state, id);
  assert.equal(r.state.entries[0].status, 'active');
  r = M.deleteEntry(r.state, id);
  assert.equal(r.changed, true);
  assert.equal(r.state.entries.length, 0);
  assert.equal(M.toggleEntry(r.state, 'nope').changed, false);
}

// 8. retrieve / assembleInjection
{
  let s = M.createDefaultState();
  s.cards.core = '用户叫我 deepseek〔出处：2026-01-01〕';
  s.cards.rules = '先结论后解释';
  s.cards.state = '正在做扩展的记忆功能';
  s.cards.profile = '中文交流；喜欢简洁';
  s = M.addEntry(s, { type: 'note', text: '我喜欢喝拿铁咖啡', tags: ['饮品'] }).state;
  s = M.addEntry(s, { type: 'note', text: '上周去看了樱花' }).state;

  const first = M.assembleInjection(s, { query: '推荐一款拿铁', isFirstTurn: true });
  assert.ok(first.startsWith('【记忆·跨会话摘要】'));
  assert.ok(first.includes('【核心记忆】'));
  assert.ok(first.includes('【行为规则】'));
  assert.ok(first.includes('【当前状态】'));
  assert.ok(first.includes('【用户画像】'));
  assert.ok(first.includes('【相关记忆】'));
  assert.ok(first.includes('拿铁咖啡'));
  assert.ok(!first.includes('上周去看了樱花'), '不相关的条目不该注入');
  assert.ok(!first.includes('出处：2026-01-01'), '出处不注入');
  assert.ok(first.includes('用户叫我 deepseek'));

  const later = M.assembleInjection(s, { query: '', isFirstTurn: false });
  assert.ok(later.includes('【核心记忆】'));
  assert.ok(!later.includes('【当前状态】'), '状态卡只在首轮');
  assert.ok(!later.includes('【相关记忆】'), '无 query 不检索相关条目');

  // 关闭注入 / 关闭记忆
  assert.equal(M.assembleInjection({ ...s, inject: false }, { isFirstTurn: true }), '');
  assert.equal(M.assembleInjection({ ...s, enabled: false }, { isFirstTurn: true }), '');

  // 空卡片空条目 → 无注入
  assert.equal(M.assembleInjection(M.createDefaultState(), { query: '你好', isFirstTurn: true }), '');

  // 卡片截断到上限
  const big = { ...M.createDefaultState(), cards: { core: '甲'.repeat(800), rules: '', state: '', profile: '' } };
  const bigInj = M.assembleInjection(big, { isFirstTurn: true });
  assert.ok(bigInj.includes('甲'.repeat(600)));
  assert.ok(!bigInj.includes('甲'.repeat(601)), '核心卡截断到 600 字');

  // 总长上限
  const s2 = M.createDefaultState();
  s2.cards = { core: '乙'.repeat(600), rules: '丙'.repeat(800), state: '丁'.repeat(400), profile: '戊'.repeat(600) };
  const s2inj = M.assembleInjection(s2, { isFirstTurn: true });
  assert.ok(s2inj.length <= 3000 + 120, '总注入受 3000 字上限约束');

  // 标废的条目不检索
  const noteId = s.entries[0].id;
  const toggled = M.toggleEntry(s, noteId).state;
  const noMatch = M.assembleInjection(toggled, { query: '拿铁', isFirstTurn: false });
  assert.ok(!noMatch.includes('拿铁咖啡'), '标废条目不参与检索');
}

// 9. buildSummaryPrompt
{
  assert.equal(M.buildSummaryPrompt([]), null);
  const p = M.buildSummaryPrompt([
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '你好呀，有什么可以帮你？' },
  ]);
  assert.ok(p && p.system && p.user);
  assert.ok(p.system.includes('摘要'));
  assert.ok(p.user.includes('用户：你好'));
  assert.ok(p.user.includes('助手：你好呀'));

  const many = [];
  for (let i = 0; i < 18; i++) many.push({ role: i % 2 ? 'assistant' : 'user', content: '旧消息-' + i });
  const trimmed = M.buildSummaryPrompt(many);
  assert.ok(!trimmed.user.includes('旧消息-0'), '默认只取最近 12 条');
  assert.ok(trimmed.user.includes('旧消息-17'));
}

// 10. export / import
{
  let s = M.createDefaultState();
  s.cards.core = '核心内容';
  s = M.addEntry(s, { type: 'fact', text: '我养了一只猫' }).state;
  const json = M.exportMemory(s);
  const parsed = JSON.parse(json);
  assert.equal(parsed.format, 'geek-memory');
  assert.equal(parsed.version, 1);
  assert.ok(parsed.exportedAt);
  const back = M.importMemory(json);
  deepEq(back, s);

  assert.throws(() => M.importMemory('not json'), /不是有效的 JSON/);
  assert.throws(() => M.importMemory('{"foo":1}'), /不是本扩展导出的记忆文件/);
}

// 11. counts
{
  let s = M.addEntry(M.createDefaultState(), { type: 'fact', text: '事实一' }).state;
  s = M.addEntry(s, { type: 'fact', text: '另一条事实' }).state;
  s = M.toggleEntry(s, s.entries[0].id).state;
  s = M.addCandidates(s, M.scanCandidates('我喜欢喝茶。')).state;
  const c = M.counts(s);
  assert.equal(c.active, 1);
  assert.equal(c.voided, 1);
  assert.equal(c.pending, 1);
}

// 12. buildStableCard / buildDynamicContext（缓存友好注入：稳定前缀与动态块分离）
{
  let s = M.createDefaultState();
  s.cards.core = '用户叫我 deepseek〔出处：2026-01-01〕';
  s.cards.rules = '先结论后解释';
  s.cards.state = '正在做扩展的记忆功能';
  s.cards.profile = '中文交流；喜欢简洁';
  s = M.addEntry(s, { type: 'note', text: '我喜欢喝拿铁咖啡', tags: ['饮品'] }).state;

  const stable = M.buildStableCard(s);
  assert.ok(stable.startsWith('【记忆·跨会话摘要】'));
  assert.ok(stable.includes('【核心记忆】') && stable.includes('【行为规则】') && stable.includes('【用户画像】'));
  assert.ok(!stable.includes('【当前状态】') && !stable.includes('【相关记忆】'), '稳定卡不含动态内容');
  assert.ok(!stable.includes('出处：'), '出处不注入');
  assert.ok(stable.includes('用户叫我 deepseek'));

  // 稳定卡与轮次 / 查询无关，逐字一致（前端前缀缓存才可能命中）
  const stableAgain = M.buildStableCard({ ...s, stats: { ...s.stats, turnCount: 5 } });
  assert.equal(stableAgain, stable, '稳定卡不随轮次/query 变化');

  const dynFirst = M.buildDynamicContext(s, { query: '推荐一款拿铁', isFirstTurn: true });
  assert.ok(dynFirst.startsWith('【记忆·本轮补充】'));
  assert.ok(dynFirst.includes('【当前状态】') && dynFirst.includes('正在做扩展的记忆功能'));
  assert.ok(dynFirst.includes('【相关记忆】') && dynFirst.includes('拿铁咖啡'));
  assert.ok(!dynFirst.includes('【核心记忆】'), '动态块不重复放稳定卡');
  assert.ok(!dynFirst.includes('出处：'), '动态块不带出处');
  assert.equal(M.buildDynamicContext(s, { query: '', isFirstTurn: false }), '', '非首轮且无检索命中 → 无动态块');

  const dynLater = M.buildDynamicContext(s, { query: '拿铁', isFirstTurn: false });
  assert.ok(dynLater.includes('【相关记忆】') && dynLater.includes('拿铁咖啡'));
  assert.ok(!dynLater.includes('【当前状态】'), '非首轮动态块不含状态卡');

  assert.equal(M.buildStableCard({ ...s, inject: false }), '');
  assert.equal(M.buildDynamicContext({ ...s, enabled: false }, { query: '拿铁', isFirstTurn: true }), '');
  assert.equal(M.buildStableCard(M.createDefaultState()), '', '空卡片 → 空串');
  assert.equal(M.buildDynamicContext(M.createDefaultState(), { isFirstTurn: true }), '', '空状态且无条目 → 空串');

  // 稳定卡截断
  const big = { ...M.createDefaultState(), cards: { core: '甲'.repeat(800), rules: '', state: '', profile: '' } };
  const bigStable = M.buildStableCard(big);
  assert.ok(bigStable.includes('甲'.repeat(600)) && !bigStable.includes('甲'.repeat(601)));
  // 动态块受总上限约束
  const huge = { ...M.createDefaultState(), cards: { core: '', rules: '', state: '丁'.repeat(2000), profile: '' } };
  const hugeDyn = M.buildDynamicContext(huge, { isFirstTurn: true });
  assert.ok(hugeDyn.length <= 3100, '动态块受 3000 字上限约束');

  // 旧 assembleInjection 仍保留原有行为（兼容）
  const legacy = M.assembleInjection(s, { query: '拿铁', isFirstTurn: true });
  assert.ok(legacy.includes('【核心记忆】') && legacy.includes('【当前状态】') && legacy.includes('【相关记忆】'));
}

console.log('memory-core: 全部用例通过');
