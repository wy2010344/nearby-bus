/**
 * 高德地图 Web 服务数据源（OSM 没有公交数据的城市回退用）。
 *
 * 取数流程：
 *   1. place/around（types=150700 公交站）分页拿半径内全部公交站 POI：
 *      POI 的 address 字段就是经过该站的线路名（如 "13路;26路"）。
 *   2. 对每个线路名调用 bus/linename（extensions=all）拿线路 id、方向（起终点）、
 *      完整 polyline 与全程站序（busstops，id/name/location/sequence）。
 *      busstops 与周边 POI 共用同一套 BV id，可以直接拼成一张线网。
 *   3. 拼成与 Overpass 完全同构的 RawData（node 站台 + relation 线路 + way 几何），
 *      交给 transit.buildModel 复用投影排序、裁剪、方向、沿途站点等全部逻辑。
 *
 * 高德坐标是 GCJ-02，底图（OpenFreeMap / OSM）是 WGS-84，所有进出坐标都做纠偏。
 * key 不写进源码也不参与构建：由用户在界面「数据源设置」里填写，只保存在本机
 * localStorage（键 nearby-bus:amap-key），随请求直接发往高德，不经过本应用其他位置。
 */
import { cacheGet, cacheSet } from './cache.ts';
import type { LatLon, LonLat, RawData, RawElement, RawMember } from './types.ts';

const HOST = 'https://restapi.amap.com';

/** 本机保存高德 key 的 localStorage 键（界面设置与测试共用） */
export const AMAP_KEY_STORAGE = 'nearby-bus:amap-key';
const AROUND_TTL_MS = 6 * 60 * 60 * 1000;
const LINE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const POI_PAGE_SIZE = 25;
const AROUND_MAX_PAGES = 60;
const LINE_MAX_PAGES = 3;

const RATE_CODES = new Set(['10004', '10014', '10015', '10016', '10019', '10020', '10021']);

export class AmapError extends Error {
  code: string;
  constructor(message: string, code = '') {
    super(message);
    this.name = 'AmapError';
    this.code = code;
  }
}

export function amapKey(): string {
  try {
    const saved = localStorage.getItem(AMAP_KEY_STORAGE);
    if (saved && saved.trim()) return saved.trim();
  } catch {
    /* localStorage 不可用 */
  }
  return '';
}

/** 保存或清除高德 key；返回是否成功写入本机存储 */
export function setAmapKey(value: string): boolean {
  const v = value.trim();
  try {
    if (v) localStorage.setItem(AMAP_KEY_STORAGE, v);
    else localStorage.removeItem(AMAP_KEY_STORAGE);
    return true;
  } catch {
    return false;
  }
}

export function hasAmapKey(): boolean {
  return !!amapKey();
}

/* ---------------- GCJ-02 ↔ WGS-84 ---------------- */

const PI = Math.PI;
const AXIS = 6378245.0;
const EE = 0.00669342162296594323;

function outOfChina(lat: number, lon: number): boolean {
  return lon < 72.004 || lon > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

/** 高德地图只覆盖中国大陆；境外查询不走高德回退 */
export function amapCovers(lat: number, lon: number): boolean {
  return !outOfChina(lat, lon);
}

function transformLat(x: number, y: number): number {
  let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(y * PI) + 40.0 * Math.sin((y / 3.0) * PI)) * 2.0) / 3.0;
  ret += ((160.0 * Math.sin((y / 12.0) * PI) + 320 * Math.sin((y * PI) / 30.0)) * 2.0) / 3.0;
  return ret;
}

function transformLon(x: number, y: number): number {
  let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0;
  ret += ((20.0 * Math.sin(x * PI) + 40.0 * Math.sin((x / 3.0) * PI)) * 2.0) / 3.0;
  ret += ((150.0 * Math.sin((x / 12.0) * PI) + 300.0 * Math.sin((x / 30.0) * PI)) * 2.0) / 3.0;
  return ret;
}

/** WGS-84 → GCJ-02（请求高德周边搜索时把本机坐标转过去） */
export function wgs84ToGcj02(lat: number, lon: number): LatLon {
  if (outOfChina(lat, lon)) return { lat, lon };
  let dLat = transformLat(lon - 105.0, lat - 35.0);
  let dLon = transformLon(lon - 105.0, lat - 35.0);
  const radLat = (lat / 180.0) * PI;
  let magic = Math.sin(radLat);
  magic = 1 - EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / (((AXIS * (1 - EE)) / (magic * sqrtMagic)) * PI);
  dLon = (dLon * 180.0) / ((AXIS / sqrtMagic) * Math.cos(radLat) * PI);
  return { lat: lat + dLat, lon: lon + dLon };
}

/** GCJ-02 → WGS-84（高德返回的所有坐标都要纠偏后再进模型） */
export function gcj02ToWgs84(lat: number, lon: number): LatLon {
  if (outOfChina(lat, lon)) return { lat, lon };
  let wLat = lat;
  let wLon = lon;
  for (let i = 0; i < 4; i++) {
    const g = wgs84ToGcj02(wLat, wLon);
    const dLat = g.lat - lat;
    const dLon = g.lon - lon;
    wLat -= dLat;
    wLon -= dLon;
    if (Math.abs(dLat) < 1e-9 && Math.abs(dLon) < 1e-9) break;
  }
  return { lat: wLat, lon: wLon };
}

/* ---------------- 文本解析（纯函数，可单测） ---------------- */

function normalizeBrackets(s: string): string {
  return s.replace(/（/g, '(').replace(/）/g, ')');
}

/** 公交站 POI 的 address 是分号分隔的线路名；去掉停运线路，去重 */
export function parseAmapLineNames(address: string | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of String(address || '').split(/[;；]/)) {
    const s = part.trim();
    if (!s || seen.has(s)) continue;
    if (/^\(停运\)|^（停运）/.test(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

export function cleanAmapStopName(name: string | undefined): string {
  return String(name || '')
    .replace(/\s+/g, ' ')
    .replace(/\s*\(公交站\)\s*$/, '')
    .trim();
}

/** 从线路全名（如 "13路(万商汇--北市区花鸟市场)"）截出最后一个顶层括号里的起终点 */
export function parseAmapLineEnds(buslineName: string): { from: string; to: string } {
  const name = normalizeBrackets(buslineName || '');
  let depth = 0;
  let start = -1;
  let group = '';
  for (let i = 0; i < name.length; i++) {
    const c = name[i];
    if (c === '(') {
      if (depth === 0) start = i;
      depth++;
    } else if (c === ')') {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start >= 0) group = name.slice(start + 1, i);
      }
    }
  }
  if (!group) return { from: '', to: '' };
  const m = group.split(/\s*(?:--|—|–|－)\s*/);
  if (m.length < 2) return { from: '', to: '' };
  return { from: m[0].trim(), to: m.slice(1).join('--').trim() };
}

/**
 * 判断 bus/linename 的某条结果是否属于地址里那个线路名：
 *   - 必须以「线路名(」开头（排除 华宁13路、易门1路 这类别的县区线路）
 *   - 线路名后紧跟的第一组括号必须正好包到结尾，除非线路名本身带括号（支线名）
 *     "25路(第三人民医院新址)(...)" 不属于 "25路"，但属于 "25路(第三人民医院新址)"
 */
export function matchesAmapLineName(buslineName: string, lineName: string): boolean {
  const name = normalizeBrackets(String(buslineName || '').trim());
  const line = normalizeBrackets(String(lineName || '').trim());
  if (!name || !line || !name.startsWith(line)) return false;
  let i = line.length;
  if (name[i] !== '(') return false;
  let depth = 0;
  for (; i < name.length; i++) {
    const c = name[i];
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return i === name.length - 1;
      if (depth < 0) return false;
    }
  }
  return false;
}

/** 高德 polyline 是 "lon,lat;lon,lat;..." GCJ-02 → WGS-84 的 [lon,lat] 列表 */
export function parseAmapPolyline(polyline: string | undefined): LonLat[] {
  const out: LonLat[] = [];
  let prevLon = NaN;
  let prevLat = NaN;
  for (const part of String(polyline || '').split(';')) {
    const bits = part.split(',');
    if (bits.length < 2) continue;
    const lon = Number(bits[0]);
    const lat = Number(bits[1]);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    const w = gcj02ToWgs84(lat, lon);
    const lo = Math.round(w.lon * 1e5) / 1e5;
    const la = Math.round(w.lat * 1e5) / 1e5;
    if (lo === prevLon && la === prevLat) continue;
    out.push([lo, la]);
    prevLon = lo;
    prevLat = la;
  }
  return out;
}

export interface RawAmapBusstop {
  id?: string;
  name?: string;
  location?: string;
  sequence?: string | number;
}

/** busstops 数组（sequence 站序）→ 按站序排好的站点，坐标纠偏到 WGS-84，重复站只留一次 */
export function parseAmapBusstops(raw: unknown): AmapLineStop[] {
  if (!Array.isArray(raw)) return [];
  const list = raw as RawAmapBusstop[];
  const ordered = list
    .map((b, i) => ({ b, i, seq: Number(b.sequence) }))
    .sort((x, y) => (Number.isFinite(x.seq) && Number.isFinite(y.seq) ? x.seq - y.seq : x.i - y.i));
  const out: AmapLineStop[] = [];
  const seen = new Set<number>();
  for (const { b } of ordered) {
    const ll = parsePoiLocation(b.location);
    if (!ll) continue;
    const id = amapPoiId(String(b.id || b.name || ''));
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: cleanAmapStopName(b.name) || '未命名站点', lat: ll.lat, lon: ll.lon });
  }
  return out;
}

function hash32(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** 高德 POI id（字符串，如 BV10524203）→ 稳定的数字节点 id */
export function amapPoiId(id: string): number {
  const digits = String(id || '').replace(/\D/g, '');
  if (digits && digits.length <= 15) {
    const n = Number(digits);
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  return 800_000_000 + (hash32(String(id)) % 100_000_000);
}

/* ---------------- 数据模型 ---------------- */

export interface AmapStop {
  id: number; // 数字节点 id（amapPoiId）
  name: string;
  lat: number;
  lon: number;
  lines: string[];
}

export interface AmapLineStop {
  id: number; // 与公交站 POI 一致的节点 id（BV... → 数字）
  name: string;
  lat: number;
  lon: number;
}

export interface AmapRoute {
  id: number; // busline id / way id
  key: string; // 线路名（作为 ref / 线路 key）
  name: string; // 高德线路全名（含起终点）
  from: string;
  to: string;
  points: LonLat[]; // WGS-84 [lon,lat]
  stops: AmapLineStop[]; // 该方向全程站点（bus/linename extensions=all 的 busstops，按站序）
}

export interface AmapQueryProgress {
  text: string;
  attempt?: number;
}

export interface AmapQueryOptions {
  lat: number;
  lon: number;
  radius: number;
  signal?: AbortSignal;
  force?: boolean;
  onProgress?: (p: AmapQueryProgress) => void;
  /**
   * 渐进结果：站点拉取完成后先回调一次（只有站点），之后每拿到一条线路的几何与站序
   * 就回调一次当前已拿到的全部结果，页面可以边到边画，不必等全部线路串行查完。
   */
  onPartial?: (raw: RawData, info: { done: number; total: number; cityName: string }) => void;
}

export interface AmapQueryResult {
  raw: RawData;
  cityName: string;
  elapsedMs: number;
  stopCount: number;
  lineCount: number;
}

/* ---------------- 网络层：串行节流 + 限流自适应重试 ---------------- */

const BASE_GAP_MS = 1050;
const MAX_GAP_MS = 3200;
let minGapMs = BASE_GAP_MS;
let nextSlotAt = 0;
let lastProgressAt = 0;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function acquireSlot(signal?: AbortSignal): Promise<void> {
  const now = Date.now();
  const at = Math.max(now, nextSlotAt);
  nextSlotAt = at + minGapMs;
  if (at > now) await sleep(at - now, signal);
}

function describeAmapError(code: string, info: string): string {
  switch (code) {
    case '10001':
      return '高德地图 key 无效或已过期';
    case '10002':
      return `这个高德 key 没有对应接口权限（${info}）`;
    case '10003':
      return '高德 Web 服务今日配额已用完，明天 0 点恢复；可在高德控制台查看用量';
    case '10005':
      return '高德 key 设置了 IP 白名单，当前出口 IP 不在白名单内';
    case '10006':
      return '高德 key 绑定的域名不匹配当前页面';
    case '10007':
      return '高德 key 开启了数字签名，静态前端直连无法通过';
    case '10009':
      return 'key 与平台不匹配：这里需要「Web 服务」类型的 key';
    case '10012':
      return '高德账号没有该接口权限';
    case '10044':
      return '高德公交线路查询今日额度已用完（USER_DAILY_QUERY_OVER_LIMIT，10044）：公交信息查询属于高级服务接口，个人 key 每日额度有限，明日 0 点恢复；已缓存的线路不受影响';
    default:
      return `高德地图接口报错：${info || '未知错误'}${code ? `（${code}）` : ''}`;
  }
}

async function apiGet(
  path: string,
  params: Record<string, string | number | undefined>,
  signal?: AbortSignal,
): Promise<Record<string, any>> {
  const key = amapKey();
  if (!key) throw new AmapError('未配置高德地图 key');

  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') query.set(k, String(v));
  query.set('key', key);
  const url = `${HOST}${path}?${query.toString()}`;

  let lastMessage = '';
  for (let attempt = 0; attempt < 7; attempt++) {
    await acquireSlot(signal);
    let json: Record<string, any>;
    try {
      const res = await fetch(url, { signal, headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      json = (await res.json()) as Record<string, any>;
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw new DOMException('Aborted', 'AbortError');
      }
      lastMessage = err instanceof Error ? err.message : String(err);
      await sleep(Math.min(2500, 500 * (attempt + 1)), signal);
      continue;
    }
    if (json.status === '1') return json;
    const info = String(json.info || 'UNKNOWN');
    const code = String(json.infocode || '');
    if (RATE_CODES.has(code)) {
      // 高德个人 key 的公交接口 QPS 很低：把全局间隔调大，指数退避后再试
      minGapMs = Math.min(MAX_GAP_MS, Math.round(minGapMs * 1.16) + 80);
      lastMessage = `限流 ${info}（${code}）`;
      await sleep(1100 + 900 * attempt, signal);
      continue;
    }
    throw new AmapError(describeAmapError(code, info), code);
  }
  throw new AmapError(`高德地图接口繁忙，多次重试仍未成功（${lastMessage || '限流'}）`);
}

function emitProgress(
  onProgress: AmapQueryOptions['onProgress'],
  text: string,
  force = false,
  attempt = 1,
): void {
  if (!onProgress) return;
  const now = Date.now();
  if (!force && now - lastProgressAt < 220) return;
  lastProgressAt = now;
  onProgress({ text, attempt });
}

/* ---------------- 缓存辅助 ---------------- */

interface CacheBox<T> {
  t: number;
  v: T;
}

async function cached<T>(key: string, ttl: number, force: boolean, load: () => Promise<T>): Promise<T> {
  if (!force) {
    const hit = await cacheGet<CacheBox<T>>(key, ttl);
    if (hit && hit.v !== undefined) return hit.v;
  }
  const value = await load();
  await cacheSet<{ v: T }>(key, { v: value });
  return value;
}

/* ---------------- 站点 POI / 线路几何 / 全程站点 ---------------- */

function parsePoiLocation(location: string | undefined): LatLon | null {
  const bits = String(location || '').split(',');
  if (bits.length < 2) return null;
  const lon = Number(bits[0]);
  const lat = Number(bits[1]);
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  return gcj02ToWgs84(lat, lon);
}

interface RawAmapPoi {
  id?: string;
  name?: string;
  address?: string;
  location?: string;
  cityname?: string;
}

function poiToStop(p: RawAmapPoi): AmapStop | null {
  const ll = parsePoiLocation(p.location);
  if (!ll) return null;
  const name = cleanAmapStopName(p.name);
  const lines = parseAmapLineNames(p.address);
  if (!name && !lines.length) return null;
  return { id: amapPoiId(String(p.id || p.name || '')), name: name || '未命名站点', lat: ll.lat, lon: ll.lon, lines };
}

function haversineMeters(a: LatLon, b: LatLon): number {
  const rad = PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(s)));
}

async function fetchAroundStops(
  lat: number,
  lon: number,
  radius: number,
  signal: AbortSignal | undefined,
  force: boolean,
  onProgress: AmapQueryOptions['onProgress'],
): Promise<{ stops: AmapStop[]; cityName: string }> {
  const gcj = wgs84ToGcj02(lat, lon);
  const location = `${gcj.lon.toFixed(6)},${gcj.lat.toFixed(6)}`;
  const r = Math.min(50000, Math.max(50, Math.round(radius)));
  const cacheKey = `amap:around:${location}:${r}`;

  return cached(cacheKey, AROUND_TTL_MS, force, async () => {
    const byId = new Map<number, AmapStop>();
    let cityName = '';
    let page = 1;
    for (; page <= AROUND_MAX_PAGES; page++) {
      emitProgress(onProgress, `获取高德公交站（第 ${page} 页）`, page === 1);
      const json = await apiGet(
        '/v3/place/around',
        {
          location,
          radius: r,
          types: '150700',
          offset: POI_PAGE_SIZE,
          page,
          extensions: 'base',
        },
        signal,
      );
      const pois = (json.pois || []) as RawAmapPoi[];
      const total = Number(json.count) || 0;
      for (const p of pois) {
        if (!cityName && p.cityname) cityName = String(p.cityname);
        const stop = poiToStop(p);
        if (!stop) continue;
        if (haversineMeters({ lat, lon }, { lat: stop.lat, lon: stop.lon }) > radius + 80) continue;
        if (!byId.has(stop.id)) byId.set(stop.id, stop);
      }
      if (!pois.length || page * POI_PAGE_SIZE >= total) break;
    }
    const stops = [...byId.values()];
    return { stops, cityName };
  });
}

async function fetchLineRoutes(
  cityName: string,
  lineKey: string,
  signal: AbortSignal | undefined,
  force: boolean,
): Promise<AmapRoute[]> {
  const cacheKey = `amap:line-all:${cityName}:${lineKey}`;
  return cached(cacheKey, LINE_TTL_MS, force, async () => {
    const out: AmapRoute[] = [];
    const seen = new Set<number>();
    let page = 1;
    for (; page <= LINE_MAX_PAGES; page++) {
      const json = await apiGet(
        '/v3/bus/linename',
        { city: cityName, keywords: lineKey, offset: 20, page, extensions: 'all' },
        signal,
      );
      const buslines = (json.buslines || []) as Array<{
        id?: string;
        name?: string;
        polyline?: string;
        busstops?: unknown;
      }>;
      for (const b of buslines) {
        const name = String(b.name || '');
        if (!matchesAmapLineName(name, lineKey)) continue;
        const rawId = Number(b.id);
        const id = Number.isFinite(rawId) && rawId > 0 ? rawId : hash32(name);
        if (seen.has(id)) continue;
        seen.add(id);
        const ends = parseAmapLineEnds(name);
        out.push({
          id,
          key: lineKey,
          name,
          from: ends.from,
          to: ends.to,
          points: parseAmapPolyline(b.polyline),
          stops: parseAmapBusstops(b.busstops),
        });
      }
      const total = Number(json.count) || 0;
      if (!buslines.length || page * 20 >= total) break;
    }
    return out;
  });
}

/** 由站点 POI 与线路几何/全程站序组装成与 Overpass 同构的 RawData */
export function buildAmapRaw(stops: AmapStop[], routes: AmapRoute[]): RawData {
  const nodeById = new Map<number, AmapLineStop>();
  const addNode = (s: AmapLineStop): void => {
    if (!nodeById.has(s.id)) nodeById.set(s.id, s);
  };
  // 半径内的公交站 POI 与每条线路带回的全程站共用同一套 BV id，天然去重合并
  for (const s of stops) addNode({ id: s.id, name: s.name, lat: s.lat, lon: s.lon });
  for (const r of routes) for (const s of r.stops || []) addNode(s);

  const elements: RawElement[] = [];
  for (const n of nodeById.values()) {
    const el: RawElement = { type: 'node', id: n.id, lat: n.lat, lon: n.lon };
    if (n.name) el.tags = { name: n.name };
    elements.push(el);
  }

  const radiusByLine = new Map<string, AmapStop[]>();
  for (const s of stops) {
    for (const lineKey of s.lines) {
      let list = radiusByLine.get(lineKey);
      if (!list) {
        list = [];
        radiusByLine.set(lineKey, list);
      }
      list.push(s);
    }
  }

  const routeIds = new Set<number>();
  const routedLines = new Set<string>();
  const pushRelation = (
    id: number,
    lineKey: string,
    from: string,
    to: string,
    members: RawMember[],
  ): void => {
    // 不写 name：buildModel 会把 name 里的冒号当成方向分隔符（"15路(19:00-21:00)" 会被截断），
    // 线路名用 ref 表示，基准标题就是 ref，方向由 from/to 表达
    const tags: Record<string, string> = { type: 'route', route: 'bus', ref: lineKey };
    if (from) tags.from = from;
    if (to) tags.to = to;
    elements.push({ type: 'relation', id, tags, members });
  };

  for (const r of routes) {
    // 优先用 bus/linename 带回来的全程站序（extensions=all）；旧缓存没带时退回半径内站点
    const lineStops: Array<{ id: number }> = r.stops?.length
      ? r.stops
      : radiusByLine.get(r.key) || [];
    if (!lineStops.length) continue;
    if (routeIds.has(r.id)) continue;
    routeIds.add(r.id);
    routedLines.add(r.key);
    const members: RawMember[] = lineStops.map((s) => ({ type: 'node', ref: s.id, role: 'stop' }));
    if (r.points.length > 1) {
      members.push({
        type: 'way',
        ref: r.id,
        role: '',
        geometry: r.points.map(([lon, lat]) => ({ lon, lat })),
      });
    }
    pushRelation(r.id, r.key, r.from, r.to, members);
  }

  // bus/linename 没搜到的线路：退化成「只有站点、没有几何」的关系，至少还能列出站点
  for (const [lineKey, lineStops] of radiusByLine) {
    if (routedLines.has(lineKey)) continue;
    const id = 900_000_000_000 + (hash32(lineKey) % 90_000_000);
    if (routeIds.has(id)) continue;
    routeIds.add(id);
    const members: RawMember[] = lineStops.map((s) => ({ type: 'node', ref: s.id, role: 'stop' }));
    pushRelation(id, lineKey, '', '', members);
  }

  return { elements };
}

/* ---------------- 查询入口 ---------------- */

export async function queryAmapRaw({
  lat,
  lon,
  radius,
  signal,
  force = false,
  onProgress,
  onPartial,
}: AmapQueryOptions): Promise<AmapQueryResult> {
  const started = performance.now();
  emitProgress(onProgress, '获取高德公交站…', true);
  const { stops, cityName } = await fetchAroundStops(lat, lon, radius, signal, force, onProgress);

  const lineNames: string[] = [];
  const seenLine = new Set<string>();
  for (const s of stops) {
    for (const lineKey of s.lines) {
      if (seenLine.has(lineKey)) continue;
      seenLine.add(lineKey);
      lineNames.push(lineKey);
    }
  }
  // 覆盖率高的线路先查，进度看起来更有信息量
  const freq = new Map<string, number>();
  for (const s of stops) for (const lineKey of s.lines) freq.set(lineKey, (freq.get(lineKey) || 0) + 1);
  lineNames.sort((a, b) => (freq.get(b) || 0) - (freq.get(a) || 0));

  // 站点先上屏：高德线路几何要逐条串行拉，等待期间至少能看到附近站点
  if (onPartial && lineNames.length) {
    onPartial(buildAmapRaw(stops, []), { done: 0, total: lineNames.length, cityName });
  }

  const routes: AmapRoute[] = [];
  let firstLineError: unknown = null;
  let lineErrors = 0;
  for (let i = 0; i < lineNames.length; i++) {
    const lineKey = lineNames[i];
    emitProgress(onProgress, `获取线路几何 ${i + 1}/${lineNames.length} · ${lineKey}`, true);
    try {
      const got = await fetchLineRoutes(cityName, lineKey, signal, force);
      routes.push(...got);
      if (onPartial && got.length) {
        onPartial(buildAmapRaw(stops, routes), { done: i + 1, total: lineNames.length, cityName });
      }
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw new DOMException('Aborted', 'AbortError');
      }
      if (!firstLineError) firstLineError = err;
      lineErrors++;
      if (
        err instanceof AmapError &&
        ['10001', '10002', '10003', '10005', '10006', '10007', '10009', '10012', '10044'].includes(err.code)
      ) {
        // key / 权限 / 每日配额问题：后面的线路也会同样失败，直接报给用户，不再逐条重试
        throw err;
      }
    }
  }
  if (lineNames.length && routes.length === 0 && lineErrors > 0 && firstLineError) {
    throw firstLineError;
  }

  const raw = buildAmapRaw(stops, routes);
  return {
    raw,
    cityName,
    elapsedMs: Math.round(performance.now() - started),
    stopCount: stops.length,
    lineCount: new Set(routes.map((r) => r.key)).size,
  };
}
