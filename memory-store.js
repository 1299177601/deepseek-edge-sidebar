// memory-store.js — 记忆数据的 IndexedDB 持久化（扩展页专属，纯本机）
// 整份记忆状态以单个对象存在 kv/state 里；数据量小（KB~几百 KB），整存整取足够。
(() => {
  'use strict';

  const DB_NAME = 'geekMemory';
  const DB_VERSION = 1;
  const STORE = 'kv';
  const KEY = 'state';

  let dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('当前环境不支持 IndexedDB'));
        return;
      }
      let req;
      try {
        req = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (err) {
        reject(err);
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        dbPromise = null;
        reject(req.error || new Error('无法打开记忆数据库'));
      };
      req.onblocked = () => {
        dbPromise = null;
        reject(new Error('记忆数据库被其他页面占用'));
      };
    });
    return dbPromise;
  }

  function run(mode, fn) {
    return openDb().then(
      (db) =>
        new Promise((resolve, reject) => {
          let req;
          const tx = db.transaction(STORE, mode);
          tx.oncomplete = () => resolve(req && typeof req.result !== 'undefined' ? req.result : undefined);
          tx.onerror = () => reject(tx.error || new Error('记忆数据库操作失败'));
          tx.onabort = () => reject(tx.error || new Error('记忆数据库事务中止'));
          try {
            req = fn(tx.objectStore(STORE));
          } catch (err) {
            reject(err);
          }
        })
    );
  }

  /** 读取记忆状态；没有或失败时返回 null（调用方用默认状态兜底）。 */
  async function load() {
    try {
      const value = await run('readonly', (store) => store.get(KEY));
      return value === undefined ? null : value;
    } catch (err) {
      console.warn('[记忆] 读取失败', err);
      return null;
    }
  }

  async function save(state) {
    await run('readwrite', (store) => store.put(state, KEY));
  }

  async function clear() {
    await run('readwrite', (store) => store.delete(KEY));
  }

  globalThis.MemoryStore = { load, save, clear };
})();
