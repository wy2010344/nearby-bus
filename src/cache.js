/**
 * IndexedDB 查询缓存：Overpass 每次要 10~60 秒，同一地点 + 半径 6 小时内直接读缓存。
 * 任何失败（隐私模式 / 配额不足）都静默忽略，不影响主流程。
 */
const DB_NAME = 'nearby-bus';
const STORE = 'overpass';
const VERSION = 1;

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('IndexedDB unavailable'));
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB blocked'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function cacheGet(key, maxAgeMs) {
  try {
    const db = await openDb();
    try {
      const rec = await new Promise((resolve, reject) => {
        const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      if (!rec || typeof rec.t !== 'number') return null;
      if (Date.now() - rec.t > maxAgeMs) return null;
      return rec;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export async function cacheSet(key, value) {
  try {
    const db = await openDb();
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put({ ...value, t: Date.now() }, key);
      await txDone(tx);
    } finally {
      db.close();
    }
  } catch {
    /* 配额不足等：忽略 */
  }
}
