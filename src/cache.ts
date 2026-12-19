/**
 * IndexedDB 缓存：
 *   overpass —— 按点查询（中心点 + 半径），6 小时内复用
 *   cities  —— 城市级公交数据，一次下载后长期保留，只有用户点“更新数据”才刷新
 * 任何失败（隐私模式 / 配额不足）都静默忽略，不影响主流程。
 */
import type { RawData, RawSummary } from './types.ts';

const DB_NAME = 'nearby-bus';
const STORE_POINT = 'overpass';
const STORE_CITY = 'cities';
const VERSION = 2;

export interface PointCacheEntry {
  res: {
    data: RawData;
    mirror?: string | null;
    elapsedMs?: number;
    osmTimestamp?: string | null;
    /** 数据来源：缺省为 OSM（Overpass）；'amap' 表示高德地图回退结果 */
    source?: 'amap';
    /** 高德城市名（补全线路全程站点时用） */
    cityName?: string;
  };
  t: number;
}

export interface CityCacheEntry {
  res: {
    data: RawData;
    summary?: RawSummary | null;
    mirror?: string | null;
    elapsedMs?: number;
    osmTimestamp?: string | null;
  };
  t: number;
}

/** 写入时还没有时间戳（putRecord 会补上 t） */
export type CityCacheValue = Omit<CityCacheEntry, 't'>;

function openDb(): Promise<IDBDatabase> {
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

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function getRecord(store: string, key: string): Promise<Record<string, unknown> | undefined> {
  const db = await openDb();
  try {
    return await new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
      const req = db.transaction(store, 'readonly').objectStore(store).get(key);
      req.onsuccess = () => resolve(req.result as Record<string, unknown> | undefined);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

async function putRecord(store: string, key: string, value: object): Promise<void> {
  const db = await openDb();
  try {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put({ ...value, t: Date.now() }, key);
    await txDone(tx);
    requestPersistentStorage();
  } finally {
    db.close();
  }
}

let persistRequested = false;

/** 首次成功写入后申请持久化存储，降低移动端被系统回收 IndexedDB / 缓存的概率（失败忽略） */
function requestPersistentStorage(): void {
  if (persistRequested) return;
  persistRequested = true;
  try {
    if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
      void navigator.storage.persist().catch(() => {});
    }
  } catch {
    /* 不支持或隐私模式：忽略 */
  }
}

export async function cacheGet<T extends { t: number }>(
  key: string,
  maxAgeMs: number,
): Promise<T | null> {
  try {
    const rec = (await getRecord(STORE_POINT, key)) as T | undefined;
    if (!rec || typeof rec.t !== 'number') return null;
    if (Date.now() - rec.t > maxAgeMs) return null;
    return rec;
  } catch {
    return null;
  }
}

export async function cacheSet<T extends object>(key: string, value: T): Promise<void> {
  try {
    await putRecord(STORE_POINT, key, value);
  } catch {
    /* 配额不足等：忽略 */
  }
}

/** 城市数据不设过期时间：只要用户没点更新，就一直用本地那份 */
export async function cityGet(cityId: string): Promise<CityCacheEntry | null> {
  try {
    const rec = await getRecord(STORE_CITY, `city:${cityId}`);
    const res = rec?.res as CityCacheEntry['res'] | undefined;
    if (!res?.data?.elements || !Array.isArray(res.data.elements)) return null;
    return rec as unknown as CityCacheEntry;
  } catch {
    return null;
  }
}

export async function citySet(cityId: string, value: CityCacheValue): Promise<boolean> {
  try {
    await putRecord(STORE_CITY, `city:${cityId}`, value);
    return true;
  } catch {
    return false;
  }
}

/**
 * 清除本机缓存数据：IndexedDB（按点查询 / 城市数据）与本应用的运行时缓存（瓦片、同源资源）。
 * 不会动 Workbox 预缓存（离线外壳）、也不会清除高德 Key 与偏好设置。
 * 返回是否全部成功（目前所有失败都静默兜底，仅在接口不可用时返回 false）。
 */
export async function clearLocalCaches(): Promise<boolean> {
  let ok = true;
  try {
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase(DB_NAME);
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    });
  } catch {
    ok = false;
  }
  try {
    if (typeof caches !== 'undefined') {
      const keys = await caches.keys();
      const mine = keys.filter((k) => k.startsWith('nearby-bus-'));
      const results = await Promise.all(mine.map((k) => caches.delete(k).catch(() => false)));
      if (mine.length && results.some((r) => !r)) ok = false;
    }
  } catch {
    ok = false;
  }
  return ok;
}
