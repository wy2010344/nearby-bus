/**
 * IndexedDB 缓存：
 *   overpass —— 按点查询（中心点 + 半径），6 小时内复用
 *   cities  —— 城市级公交数据，一次下载后长期保留，只有用户点“更新数据”才刷新
 * 任何失败（隐私模式 / 配额不足）都静默忽略，不影响主流程。
 */
const DB_NAME = 'nearby-bus';
const STORE_POINT = 'overpass';
const STORE_CITY = 'cities';
const VERSION = 2;

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('IndexedDB unavailable'));
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of [STORE_POINT, STORE_CITY]) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
      }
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

async function getRecord(store, key) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const req = db.transaction(store, 'readonly').objectStore(store).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

async function putRecord(store, key, value) {
  const db = await openDb();
  try {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put({ ...value, t: Date.now() }, key);
    await txDone(tx);
  } finally {
    db.close();
  }
}

export async function cacheGet(key, maxAgeMs) {
  try {
    const rec = await getRecord(STORE_POINT, key);
    if (!rec || typeof rec.t !== 'number') return null;
    if (Date.now() - rec.t > maxAgeMs) return null;
    return rec;
  } catch {
    return null;
  }
}

export async function cacheSet(key, value) {
  try {
    await putRecord(STORE_POINT, key, value);
  } catch {
    /* 配额不足等：忽略 */
  }
}

/** 城市数据不设过期时间：只要用户没点更新，就一直用本地那份 */
export async function cityGet(cityId) {
  try {
    const rec = await getRecord(STORE_CITY, `city:${cityId}`);
    if (!rec?.res?.data?.elements || !Array.isArray(rec.res.data.elements)) return null;
    return rec;
  } catch {
    return null;
  }
}

export async function citySet(cityId, value) {
  try {
    await putRecord(STORE_CITY, `city:${cityId}`, value);
    return true;
  } catch {
    return false;
  }
}
