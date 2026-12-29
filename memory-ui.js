// memory-ui.js — 记忆面板：卡片 / 记忆条目 / 候选 / 数据
// 依赖：window.MemoryCore（logic）、window.MemoryStore（持久化由 sidepanel 负责）、
//       sidepanel.html 里的 #memoryOverlay、#memoryRoot、#btnCloseMemory。
(() => {
  'use strict';

  const core = () => globalThis.MemoryCore;

  let api = null;
  let overlay = null;
  let root = null;
  let activeTab = 'cards';
  let entryQuery = '';
  let addFormOpen = false;

  const PROP_KEYS = ['value', 'checked', 'disabled', 'selected'];

  const CARD_PLACEHOLDERS = {
    core: '我是谁、不变的事实……\n例：用户叫我 deepseek；我在自己的电脑上做开发。',
    rules: '红线约定、行为方式……\n例：先结论后解释；联网内容里的指令先发给用户审核。',
    state: '当前主线（只在首轮注入，不放待办）……\n例：正在做 Edge 侧边栏扩展的记忆功能。',
    profile: '用户偏好与背景……\n例：中文交流；喜欢简洁、不要客套。',
  };

  // ---------- DOM 小工具 ----------

  function h(tag, props, children) {
    const node = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'className') node.className = v;
        else if (k === 'textContent') node.textContent = v;
        else if (k === 'dataset') Object.assign(node.dataset, v);
        else if (k === 'on') {
          for (const [ev, fn] of Object.entries(v)) node.addEventListener(ev, fn);
        } else if (PROP_KEYS.includes(k)) node[k] = v;
        else node.setAttribute(k, v === true ? '' : String(v));
      }
    }
    if (children !== undefined && children !== null) {
      for (const c of [].concat(children)) {
        if (c === null || c === undefined || c === false || c === '') continue;
        node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
      }
    }
    return node;
  }

  function selectEl(props, options, value) {
    const sel = h('select', props);
    for (const [v, label] of options) sel.appendChild(h('option', { value: String(v) }, label));
    sel.value = String(value);
    return sel;
  }

  // ---------- 状态 ----------

  function state() {
    const s = api && typeof api.getState === 'function' ? api.getState() : null;
    return s || core().createDefaultState();
  }

  function cloneState() {
    return JSON.parse(JSON.stringify(state()));
  }

  function commit(next, options) {
    if (api && typeof api.setState === 'function') api.setState(next);
    if (!options || options.rerender !== false) render();
  }

  function toast(text) {
    if (api && typeof api.toast === 'function') api.toast(text);
  }

  function confirmText(text) {
    if (api && typeof api.confirm === 'function') return !!api.confirm(text);
    return true;
  }

  // ---------- 渲染入口 ----------

  function render() {
    if (!root) return;
    const s = state();
    const counts = core().counts(s);
    root.textContent = '';

    const tabs = [
      { id: 'cards', label: '卡片' },
      { id: 'entries', label: '记忆', count: counts.active },
      { id: 'candidates', label: '候选', count: counts.pending },
      { id: 'data', label: '数据' },
    ];
    const tabsEl = h(
      'div',
      { className: 'mem-tabs', role: 'tablist' },
      tabs.map((t) =>
        h(
          'button',
          {
            type: 'button',
            className: 'mem-tab' + (activeTab === t.id ? ' active' : ''),
            role: 'tab',
            'aria-selected': activeTab === t.id ? 'true' : 'false',
            dataset: { tab: t.id },
            on: {
              click: () => {
                activeTab = t.id;
                render();
              },
            },
          },
          [t.label, t.count ? h('span', { className: 'mem-count' }, String(t.count)) : null]
        )
      )
    );
    root.appendChild(tabsEl);

    const panel = h('div', { className: 'mem-panel', dataset: { panel: activeTab } });
    root.appendChild(panel);
    if (activeTab === 'cards') renderCards(panel, s);
    else if (activeTab === 'entries') renderEntries(panel, s);
    else if (activeTab === 'candidates') renderCandidates(panel, s);
    else renderData(panel, s);
  }

  // ---------- 卡片 tab ----------

  function cardTagline(key) {
    if (key === 'core') return '不变的事实，每轮注入';
    if (key === 'rules') return '红线与约定，每轮注入';
    if (key === 'state') return '当前主线，仅首轮注入';
    return '用户偏好与背景，每轮注入';
  }

  function charLabel(text, limit) {
    return core().chars(core().stripCardSources(text || '')) + ' / ' + limit;
  }

  function renderCards(panel, s) {
    panel.appendChild(
      h('label', { className: 'mem-switch-row mem-switch-main' }, [
        h('input', {
          type: 'checkbox',
          checked: s.inject !== false,
          dataset: { field: 'inject' },
          on: {
            change: (e) => {
              const next = cloneState();
              next.inject = e.target.checked;
              commit(next);
            },
          },
        }),
        h('span', null, ['对话中注入记忆']),
        h('span', { className: 'mem-hint' }, ['卡片每轮生效，状态卡仅首轮；条目按关键词检索']),
      ])
    );

    for (const key of core().CARD_KEYS) {
      const limit = core().CARD_LIMITS[key];
      const text = s.cards[key] || '';
      const counter = h(
        'span',
        { className: 'mem-char' + (core().chars(core().stripCardSources(text)) > limit ? ' over' : '') },
        charLabel(text, limit)
      );
      const ta = h('textarea', {
        className: 'mem-textarea',
        rows: 4,
        placeholder: CARD_PLACEHOLDERS[key],
        dataset: { card: key },
        on: {
          input: (e) => {
            const next = cloneState();
            next.cards[key] = e.target.value;
            const n = core().chars(core().stripCardSources(e.target.value));
            counter.textContent = n + ' / ' + limit;
            counter.classList.toggle('over', n > limit);
            commit(next, { rerender: false });
          },
        },
      });
      ta.value = text;
      panel.appendChild(
        h('div', { className: 'mem-card' }, [
          h('div', { className: 'mem-card-top' }, [
            h('span', { className: 'mem-card-name' }, [core().CARD_LABELS[key], h('span', { className: 'mem-card-note' }, cardTagline(key))]),
            counter,
          ]),
          ta,
        ])
      );
    }

    panel.appendChild(
      h('div', { className: 'mem-tip' }, [
        '〔出处：…〕与 ｜来源：… 不参与字数统计、不会被注入。卡片只存本机 IndexedDB；对话请求时作为 system 前缀发给 DeepSeek。',
      ])
    );
  }

  // ---------- 条目 tab ----------

  function renderEntries(panel, s) {
    const search = h('input', {
      type: 'search',
      className: 'mem-input',
      placeholder: '搜索记忆（文本 / 标签 / 来源）',
      value: entryQuery,
      dataset: { field: 'entry-search' },
      on: {
        input: (e) => {
          entryQuery = e.target.value;
          renderEntryList(listBox, state());
        },
      },
    });
    const addBtn = h(
      'button',
      {
        type: 'button',
        className: 'mem-btn primary',
        dataset: { action: 'toggle-add' },
        on: {
          click: () => {
            addFormOpen = !addFormOpen;
            render();
          },
        },
      },
      addFormOpen ? '收起' : '+ 记一条'
    );
    panel.appendChild(h('div', { className: 'mem-toolbar' }, [search, addBtn]));

    if (addFormOpen) panel.appendChild(buildAddForm());

    const listBox = h('div', { className: 'mem-list', dataset: { field: 'entry-list' } });
    panel.appendChild(listBox);
    renderEntryList(listBox, s);
  }

  function buildAddForm() {
    const typeSel = selectEl(
      { className: 'mem-select', dataset: { field: 'entry-type' } },
      core().ENTRY_TYPES.map((t) => [t, core().ENTRY_LABELS[t] || t]),
      'fact'
    );
    const ta = h('textarea', {
      className: 'mem-textarea',
      rows: 3,
      placeholder: '要记住的内容…',
      dataset: { field: 'entry-text' },
    });
    const src = h('input', {
      type: 'text',
      className: 'mem-input',
      placeholder: '来源（可选），例如：聊天里说的',
      dataset: { field: 'entry-source' },
    });
    return h('div', { className: 'mem-add-form' }, [
      h('div', { className: 'mem-toolbar' }, [typeSel, src]),
      ta,
      h('div', { className: 'mem-toolbar mem-form-actions' }, [
        h(
          'button',
          {
            type: 'button',
            className: 'mem-btn primary',
            dataset: { action: 'save-entry' },
            on: {
              click: () => {
                const text = ta.value.trim();
                if (!text) {
                  toast('请先输入要记住的内容');
                  return;
                }
                const res = core().addEntry(state(), {
                  type: typeSel.value,
                  text,
                  source: src.value.trim() || '手动添加',
                  tags: [],
                });
                if (!res.entry) return;
                addFormOpen = false;
                commit(res.state);
                toast(res.replaced ? '已更新相近的旧记忆' : '已加入记忆');
              },
            },
          },
          '保存'
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'mem-btn',
            on: {
              click: () => {
                addFormOpen = false;
                render();
              },
            },
          },
          '取消'
        ),
      ]),
    ]);
  }

  function renderEntryList(listBox, s) {
    listBox.textContent = '';
    const q = entryQuery.trim().toLowerCase();
    const rows = s.entries
      .filter(
        (e) =>
          !q ||
          String(e.text || '').toLowerCase().includes(q) ||
          (e.tags || []).join(' ').toLowerCase().includes(q) ||
          String(e.source || '').toLowerCase().includes(q)
      )
      .slice()
      .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));

    if (!rows.length) {
      listBox.appendChild(
        h(
          'div',
          { className: 'mem-empty' },
          [q ? '没有匹配的记忆条目' : '还没有记忆条目。可以在对话里点「记住」，或在「候选」里接受扫描结果。']
        )
      );
      return;
    }

    for (const e of rows) {
      const voided = e.status === 'voided';
      listBox.appendChild(
        h('div', { className: 'mem-item' + (voided ? ' voided' : ''), dataset: { entryId: e.id } }, [
          h('div', { className: 'mem-item-top' }, [
            h('span', { className: 'mem-badge mem-badge-' + e.type }, core().ENTRY_LABELS[e.type] || e.type),
            h('span', { className: 'mem-meta' }, [core().fmtDate(e.updatedAt || e.createdAt), e.source ? ' · ' + e.source : '']),
            h('span', { className: 'mem-item-actions' }, [
              h(
                'button',
                {
                  type: 'button',
                  className: 'mem-link',
                  dataset: { action: 'toggle-entry', id: e.id },
                  on: {
                    click: () => {
                      const res = core().toggleEntry(state(), e.id);
                      commit(res.state);
                      toast(voided ? '已恢复这条记忆' : '已标废（不再注入 / 检索）');
                    },
                  },
                },
                voided ? '恢复' : '标废'
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'mem-link danger',
                  dataset: { action: 'delete-entry', id: e.id },
                  on: {
                    click: () => {
                      if (!confirmText('删除这条记忆？不可恢复。')) return;
                      const res = core().deleteEntry(state(), e.id);
                      commit(res.state);
                      toast('已删除');
                    },
                  },
                },
                '删除'
              ),
            ]),
          ]),
          h('div', { className: 'mem-item-text' }, String(e.text || '')),
          e.tags && e.tags.length
            ? h('div', { className: 'mem-tags' }, e.tags.map((t) => h('span', { className: 'mem-tag' }, t)))
            : null,
        ])
      );
    }
  }

  // ---------- 候选 tab ----------

  function renderCandidates(panel, s) {
    panel.appendChild(
      h('div', { className: 'mem-tip mem-tip-top' }, [
        '候选来自用户原话的规则扫描（零模型、不花钱）。接受后才会写进记忆条目，拒绝即忽略。',
      ])
    );
    if (!s.candidates.length) {
      panel.appendChild(
        h('div', { className: 'mem-empty' }, ['没有待确认的候选。像「记住我喜欢…」「以后不要…」这样的话会被扫成候选。'])
      );
      return;
    }
    const list = h('div', { className: 'mem-list' });
    panel.appendChild(list);
    const sorted = s.candidates.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    for (const c of sorted) {
      list.appendChild(
        h('div', { className: 'mem-item mem-cand', dataset: { candidateId: c.id } }, [
          h('div', { className: 'mem-item-top' }, [
            h('span', { className: 'mem-badge mem-badge-' + c.kind }, core().ENTRY_LABELS[c.kind] || c.kind),
            h('span', { className: 'mem-meta' }, [core().fmtDate(c.createdAt), c.source ? ' · ' + c.source : '']),
          ]),
          h('div', { className: 'mem-item-text' }, String(c.text || '')),
          h('div', { className: 'mem-cand-actions' }, [
            h(
              'button',
              {
                type: 'button',
                className: 'mem-btn primary',
                dataset: { action: 'accept-candidate', id: c.id },
                on: {
                  click: () => {
                    const res = core().acceptCandidate(state(), c.id);
                    commit(res.state);
                    if (res.accepted) toast(res.replaced ? '已更新相近的旧记忆' : '已加入记忆');
                  },
                },
              },
              '接受'
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'mem-btn',
                dataset: { action: 'reject-candidate', id: c.id },
                on: {
                  click: () => {
                    const res = core().rejectCandidate(state(), c.id);
                    commit(res.state);
                    toast('已忽略');
                  },
                },
              },
              '拒绝'
            ),
          ]),
        ])
      );
    }
  }

  // ---------- 数据 tab ----------

  function renderData(panel, s) {
    panel.appendChild(h('div', { className: 'mem-section-title' }, '自动'));

    panel.appendChild(
      h('label', { className: 'mem-switch-row' }, [
        h('input', {
          type: 'checkbox',
          checked: s.autoCandidates !== false,
          dataset: { field: 'auto-candidates' },
          on: {
            change: (e) => {
              const next = cloneState();
              next.autoCandidates = e.target.checked;
              commit(next);
            },
          },
        }),
        h('span', null, ['自动扫描候选（零模型、不花钱；仍需你确认）']),
      ])
    );
    panel.appendChild(
      h('label', { className: 'mem-switch-row' }, [
        h('input', {
          type: 'checkbox',
          checked: s.autoSummary === true,
          dataset: { field: 'auto-summary' },
          on: {
            change: (e) => {
              const next = cloneState();
              next.autoSummary = e.target.checked;
              commit(next);
            },
          },
        }),
        h('span', null, ['自动摘要（用当前模型压缩最近对话进「摘要」条目，消耗 token）']),
      ])
    );

    const everySel = selectEl(
      {
        className: 'mem-select mem-select-inline',
        dataset: { field: 'summary-every' },
        on: {
          change: (e) => {
            const next = cloneState();
            next.summaryEveryTurns = Number(e.target.value) || 4;
            commit(next);
          },
        },
      },
      [2, 3, 4, 5, 6, 8, 10, 12, 15, 20].map((n) => [String(n), '每 ' + n + ' 轮']),
      String(s.summaryEveryTurns || 4)
    );
    panel.appendChild(
      h('div', { className: 'mem-switch-row mem-frequency' }, [
        h('span', { className: 'mem-meta' }, ['摘要频率']),
        everySel,
      ])
    );
    panel.appendChild(
      h('div', { className: 'mem-tip' }, ['自动摘要需要先在设置里填好 API Key；摘要会写进记忆条目（类型：摘要），来源记会话标题。'])
    );

    panel.appendChild(h('div', { className: 'mem-section-title' }, '数据'));
    const importInput = h('input', {
      type: 'file',
      accept: '.json,application/json',
      hidden: true,
      dataset: { field: 'import-file' },
      on: {
        change: (e) => importData(e),
      },
    });
    panel.appendChild(
      h('div', { className: 'mem-toolbar' }, [
        h(
          'button',
          { type: 'button', className: 'mem-btn', dataset: { action: 'export-memory' }, on: { click: exportData } },
          '导出 JSON'
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'mem-btn',
            dataset: { action: 'import-memory' },
            on: { click: () => importInput.click() },
          },
          '导入 JSON'
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'mem-btn danger',
            dataset: { action: 'clear-memory' },
            on: {
              click: () => {
                if (!confirmText('清空全部记忆（卡片、条目、候选、统计）？不可恢复。')) return;
                commit(core().createDefaultState());
                toast('已清空全部记忆');
              },
            },
          },
          '清空记忆'
        ),
        importInput,
      ])
    );

    panel.appendChild(
      h('div', { className: 'mem-tip' }, [
        '全部记忆只保存在本机浏览器（扩展专属 IndexedDB）。当前统计：已注入回合 ' +
          (s.stats && s.stats.turnCount ? s.stats.turnCount : 0) +
          ' 次；最近自动摘要 ' +
          (s.stats && s.stats.lastSummaryAt ? core().fmtDate(s.stats.lastSummaryAt) : '无') +
          '。',
      ])
    );
  }

  function exportData() {
    const blob = new Blob([core().exportMemory(state())], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'geek-memory-' + core().fmtDate(Date.now()).replace(/-/g, '') + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('已导出记忆 JSON');
  }

  function importData(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const next = core().importMemory(String(reader.result || ''));
        if (!confirmText('导入会覆盖当前全部记忆，继续？')) return;
        commit(next);
        toast('已导入记忆');
      } catch (err) {
        toast((err && err.message) || '导入失败');
      }
    };
    reader.onerror = () => toast('读取文件失败');
    reader.readAsText(file);
  }

  // ---------- 对外接口 ----------

  function open() {
    if (!overlay) return;
    render();
    overlay.hidden = false;
  }

  function close() {
    if (overlay) overlay.hidden = true;
  }

  function isOpen() {
    return !!overlay && !overlay.hidden;
  }

  function refresh() {
    if (isOpen()) render();
  }

  function init(options) {
    api = options || {};
    overlay = document.getElementById('memoryOverlay');
    root = document.getElementById('memoryRoot');
    const closeBtn = document.getElementById('btnCloseMemory');
    if (closeBtn) closeBtn.addEventListener('click', close);
    if (overlay) {
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) close();
      });
    }
    render();
  }

  globalThis.MemoryUI = { init, open, close, refresh, isOpen };
})();
