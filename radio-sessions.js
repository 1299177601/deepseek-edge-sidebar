// radio-sessions.js — 电台/视频翻译的会话与消息持久化。
// 生产环境用 IndexedDB（扩展页面同源，侧栏与 offscreen 共享）；
// Node 自测环境没有 indexedDB，自动回退到内存 Map，接口行为一致。
(function (global) {
  'use strict';

  const DB_NAME = 'radioTranslateSessions';
  const DB_VERSION = 1;
  const STORE_SESSIONS = 'sessions';
  const STORE_MESSAGES = 'messages';

  function hasIndexedDB() {
    return typeof indexedDB !== 'undefined' && indexedDB && typeof indexedDB.open === 'function';
  }
  function uid() {
    try {
      if (global.crypto && typeof global.crypto.randomUUID === 'function') return global.crypto.randomUUID();
    } catch (e) {
      /* ignore */
    }
    return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }
  function clone(o) {
    if (o === null || o === undefined) return o;
    try {
      return JSON.parse(JSON.stringify(o));
    } catch (e) {
      return o;
    }
  }
  function pad2(n) {
    return String(n).padStart(2, '0');
  }
  function defaultTitle(ts) {
    const d = new Date(ts || Date.now());
    return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  // ---------------- IndexedDB 底层 ----------------
  let cachedDb = null;
  let opening = null;
  function openDb() {
    if (!hasIndexedDB()) return Promise.resolve(null);
    if (cachedDb) return Promise.resolve(cachedDb);
    if (opening) return opening;
    opening = new Promise((resolve, reject) => {
      let req;
      try {
        req = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (e) {
        opening = null;
        reject(e);
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_SESSIONS)) db.createObjectStore(STORE_SESSIONS, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(STORE_MESSAGES)) {
          const ms = db.createObjectStore(STORE_MESSAGES, { keyPath: 'id' });
          ms.createIndex('bySession', 'sessionId', { unique: false });
        }
      };
      req.onsuccess = () => {
        cachedDb = req.result;
        opening = null;
        resolve(cachedDb);
      };
      req.onerror = () => {
        opening = null;
        reject(req.error || new Error('indexedDB open failed'));
      };
    });
    return opening;
  }

  function idbTx(db, stores, mode, work) {
    return new Promise((resolve, reject) => {
      let tx;
      try {
        tx = db.transaction(stores, mode);
      } catch (e) {
        reject(e);
        return;
      }
      let result;
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || new Error('transaction failed'));
      tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
      try {
        work(tx, (v) => {
          result = v;
        }, reject);
      } catch (e) {
        try {
          tx.abort();
        } catch (e2) {
          /* ignore */
        }
        reject(e);
      }
    });
  }

  // ---------------- 内存回退（自测环境） ----------------
  const mem = { sessions: new Map(), messages: new Map() };

  // ---------------- 会话 API ----------------
  async function listSessions() {
    if (!hasIndexedDB()) {
      return [...mem.sessions.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).map(clone);
    }
    const db = await openDb();
    return idbTx(db, STORE_SESSIONS, 'readonly', (tx, done) => {
      const req = tx.objectStore(STORE_SESSIONS).getAll();
      req.onsuccess = () => done((req.result || []).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)));
    });
  }

  async function getSession(id) {
    if (!id) return null;
    if (!hasIndexedDB()) return clone(mem.sessions.get(id) || null);
    const db = await openDb();
    return idbTx(db, STORE_SESSIONS, 'readonly', (tx, done) => {
      const req = tx.objectStore(STORE_SESSIONS).get(id);
      req.onsuccess = () => done(req.result || null);
    });
  }

  async function createSession(opts) {
    const now = Date.now();
    const o = opts && typeof opts === 'object' ? opts : {};
    const s = Object.assign(
      { id: uid(), title: defaultTitle(now), guidePrompt: '', summary: '', summaryUpToSeq: 0, lastSeq: 0 },
      o,
      { createdAt: now, updatedAt: now }
    );
    if (!s.title) s.title = defaultTitle(now);
    if (!hasIndexedDB()) {
      mem.sessions.set(s.id, clone(s));
      return clone(s);
    }
    const db = await openDb();
    return idbTx(db, STORE_SESSIONS, 'readwrite', (tx, done) => {
      tx.objectStore(STORE_SESSIONS).put(clone(s));
      done(clone(s));
    });
  }

  async function updateSession(id, patch) {
    if (!hasIndexedDB()) {
      const s = mem.sessions.get(id);
      if (!s) throw new Error('会话不存在');
      Object.assign(s, clone(patch) || {});
      return clone(s);
    }
    const db = await openDb();
    return idbTx(db, STORE_SESSIONS, 'readwrite', (tx, done, fail) => {
      const store = tx.objectStore(STORE_SESSIONS);
      const req = store.get(id);
      req.onsuccess = () => {
        if (!req.result) {
          fail(new Error('会话不存在'));
          try {
            tx.abort();
          } catch (e) {
            /* ignore */
          }
          return;
        }
        const s = Object.assign(req.result, clone(patch) || {});
        store.put(s);
        done(s);
      };
    });
  }

  async function deleteSession(id) {
    if (!hasIndexedDB()) {
      mem.sessions.delete(id);
      for (const [k, m] of mem.messages) {
        if (m.sessionId === id) mem.messages.delete(k);
      }
      return;
    }
    const db = await openDb();
    return idbTx(db, [STORE_SESSIONS, STORE_MESSAGES], 'readwrite', (tx) => {
      tx.objectStore(STORE_SESSIONS).delete(id);
      const cur = tx.objectStore(STORE_MESSAGES).index('bySession').openCursor(IDBKeyRange.only(id));
      cur.onsuccess = () => {
        const c = cur.result;
        if (c) {
          c.delete();
          c.continue();
        }
      };
    });
  }

  // ---------------- 消息 API ----------------
  // 按 id upsert：同一个字幕条目先写 pending 再写 done 时只更新不新增。
  async function upsertMessage(sessionId, msg) {
    if (!sessionId) throw new Error('sessionId required');
    const incoming = clone(msg || {});
    if (!hasIndexedDB()) {
      const s = mem.sessions.get(sessionId);
      if (!s) throw new Error('会话不存在');
      const id = incoming.id || uid();
      const prev = mem.messages.get(id);
      if (prev) {
        if (prev.sessionId !== sessionId) throw new Error('消息归属会话不一致');
        const merged = Object.assign({}, prev, incoming, { id, sessionId, seq: prev.seq });
        mem.messages.set(id, merged);
        s.updatedAt = Date.now();
        return clone(merged);
      }
      s.lastSeq = (s.lastSeq || 0) + 1;
      s.updatedAt = Date.now();
      const m = Object.assign({ createdAt: Date.now(), status: 'done' }, incoming, { id, sessionId, seq: s.lastSeq });
      mem.messages.set(id, m);
      return clone(m);
    }
    const db = await openDb();
    return idbTx(db, [STORE_SESSIONS, STORE_MESSAGES], 'readwrite', (tx, done, fail) => {
      const ss = tx.objectStore(STORE_SESSIONS);
      const ms = tx.objectStore(STORE_MESSAGES);
      const createNew = () => {
        const sreq = ss.get(sessionId);
        sreq.onsuccess = () => {
          const s = sreq.result;
          if (!s) {
            fail(new Error('会话不存在'));
            try {
              tx.abort();
            } catch (e) {
              /* ignore */
            }
            return;
          }
          s.lastSeq = (s.lastSeq || 0) + 1;
          s.updatedAt = Date.now();
          ss.put(s);
          const m = Object.assign({ createdAt: Date.now(), status: 'done' }, incoming, {
            id: incoming.id || uid(),
            sessionId,
            seq: s.lastSeq
          });
          ms.put(m);
          done(m);
        };
      };
      if (incoming.id) {
        const mreq = ms.get(incoming.id);
        mreq.onsuccess = () => {
          const prev = mreq.result;
          if (prev && prev.sessionId === sessionId) {
            const merged = Object.assign({}, prev, incoming, { id: prev.id, sessionId, seq: prev.seq });
            ms.put(merged);
            done(merged);
          } else {
            createNew();
          }
        };
      } else {
        createNew();
      }
    });
  }

  async function listMessages(sessionId) {
    if (!hasIndexedDB()) {
      return [...mem.messages.values()]
        .filter((m) => m.sessionId === sessionId)
        .sort((a, b) => (a.seq || 0) - (b.seq || 0))
        .map(clone);
    }
    const db = await openDb();
    return idbTx(db, STORE_MESSAGES, 'readonly', (tx, done) => {
      const req = tx.objectStore(STORE_MESSAGES).index('bySession').getAll(IDBKeyRange.only(sessionId));
      req.onsuccess = () => done((req.result || []).slice().sort((a, b) => (a.seq || 0) - (b.seq || 0)));
    });
  }

  async function clearMessages(sessionId) {
    if (!hasIndexedDB()) {
      for (const [k, m] of mem.messages) {
        if (m.sessionId === sessionId) mem.messages.delete(k);
      }
      const s = mem.sessions.get(sessionId);
      if (s) {
        s.lastSeq = 0;
        s.summary = '';
        s.summaryUpToSeq = 0;
        s.updatedAt = Date.now();
      }
      return;
    }
    const db = await openDb();
    return idbTx(db, [STORE_SESSIONS, STORE_MESSAGES], 'readwrite', (tx) => {
      const ss = tx.objectStore(STORE_SESSIONS);
      const cur = tx.objectStore(STORE_MESSAGES).index('bySession').openCursor(IDBKeyRange.only(sessionId));
      cur.onsuccess = () => {
        const c = cur.result;
        if (c) {
          c.delete();
          c.continue();
        }
      };
      const sreq = ss.get(sessionId);
      sreq.onsuccess = () => {
        const s = sreq.result;
        if (s) {
          s.lastSeq = 0;
          s.summary = '';
          s.summaryUpToSeq = 0;
          s.updatedAt = Date.now();
          ss.put(s);
        }
      };
    });
  }

  // ---------------- 上下文组装 ----------------
  // 返回给 offscreen 翻译用：会话提示词、摘要、最近 maxPairs 条已完成的英文+中文、最近一组插话问答。
  function contextFromData(session, msgs, opts) {
    const list = Array.isArray(msgs) ? msgs : [];
    let limit = 6;
    if (opts && opts.maxPairs !== undefined && Number.isFinite(Number(opts.maxPairs))) {
      limit = Math.max(0, Math.min(20, Math.floor(Number(opts.maxPairs))));
    }
    const trans = list.filter((m) => m && m.role === 'translation' && m.status === 'done' && m.zh);
    const pairs = (limit > 0 ? trans.slice(-limit) : []).map((m) => ({ rawEn: m.rawEn || '', zh: m.zh || '' }));
    const interjections = [];
    let lastInter = null;
    for (const m of list) {
      if (m && m.role === 'interjection') lastInter = m;
    }
    if (lastInter) {
      let answer = '';
      for (const m of list) {
        if (m && m.role === 'assistant' && (m.seq || 0) > (lastInter.seq || 0)) {
          answer = m.content || m.text || '';
          break;
        }
      }
      const question = lastInter.content || lastInter.text || '';
      if (question || answer) interjections.push({ question, answer });
    }
    return {
      sessionId: session ? session.id : '',
      guidePrompt: session ? session.guidePrompt || '' : '',
      summary: session ? session.summary || '' : '',
      pairs,
      interjections
    };
  }

  async function getContext(sessionId, opts) {
    if (!sessionId) return { sessionId: '', guidePrompt: '', summary: '', pairs: [], interjections: [] };
    const s = await getSession(sessionId);
    if (!s) return { sessionId, guidePrompt: '', summary: '', pairs: [], interjections: [] };
    const msgs = await listMessages(sessionId);
    return contextFromData(s, msgs, opts);
  }

  global.RadioSessions = {
    defaultTitle,
    openDb,
    listSessions,
    getSession,
    createSession,
    updateSession,
    deleteSession,
    upsertMessage,
    listMessages,
    clearMessages,
    getContext,
    contextFromData
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
