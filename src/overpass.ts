/**
 * Overpass API 查询层。
 *
 * 一次请求拿回三样东西：
 *   1. 半径内的公交站点（node: highway=bus_stop / public_transport=platform|stop_position；way: public_transport=platform）
 *   2. 成员里包含这些站点的公交线路关系（type=route, route=bus|trolleybus）
 *   3. 这些线路关系成员的完整几何（out body geom），用于画线
 *
 * 公共 Overpass 实例经常 502 / 超时，所以按镜像顺序尝试、整体再重试一轮。
 *
 * 另外还把这些线路关系「全程经过的站点」一并输出（relation 成员里的 stop/platform），
 * 这样选中线路后能列出沿途所有站（哪怕站点在半径之外），点某个站还能跳过去按半径重搜。
 * 这一段是可选的：扩展查询在所有镜像上都失败时，会自动退回基础查询（功能降级但仍可用）。
 */
import type { BBox } from './cities.ts';
import type { RawData } from './types.ts';

export interface OverpassMirror {
  name: string;
  url: string;
  timeoutMs: number;
}

export interface QueryProgress {
  mirror: string;
  attempt: number;
  round: number;
}

export interface QueryOptions {
  signal?: AbortSignal;
  onProgress?: (p: QueryProgress) => void;
  retryDelayMs?: number;
}

export interface OverpassResult {
  data: RawData;
  mirror: string;
  elapsedMs: number;
  query: string;
  partialStops?: boolean;
}

export const OVERPASS_MIRRORS: OverpassMirror[] = [
  { name: 'overpass-api.de', url: 'https://overpass-api.de/api/interpreter', timeoutMs: 95_000 },
  { name: 'maps.mail.ru', url: 'https://maps.mail.ru/osm/tools/overpass/api/interpreter', timeoutMs: 40_000 },
  { name: 'overpass.kumi.systems', url: 'https://overpass.kumi.systems/api/interpreter', timeoutMs: 35_000 },
  { name: 'overpass.private.coffee', url: 'https://overpass.private.coffee/api/interpreter', timeoutMs: 35_000 },
];

// 全市下载比按点查询大几十倍（例如北京城区约 60 MB），超时放宽，优先用较稳的镜像
const CITY_MIRRORS: OverpassMirror[] = [
  { ...OVERPASS_MIRRORS[1], timeoutMs: 260_000 },
  { ...OVERPASS_MIRRORS[0], timeoutMs: 260_000 },
  { ...OVERPASS_MIRRORS[2], timeoutMs: 180_000 },
  { ...OVERPASS_MIRRORS[3], timeoutMs: 180_000 },
];

export class OverpassError extends Error {
  attempts: string[];
  constructor(message: string, attempts: string[]) {
    super(message);
    this.name = 'OverpassError';
    this.attempts = attempts;
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 线路关系「全程经过的站点」补充查询片段。
 * 关系成员里的 stop / platform 节点与站台本身也是元素，用递归 + 标签过滤取出来，
 * 这样它们的名字和坐标就跟着响应一起回来（否则只有半径内的站点有名字）。
 */
const MEMBER_STOPS_Q = `
node(r.routes)["public_transport"~"^(platform|stop_position)$"]->.ms1;
node(r.routes)["highway"="bus_stop"]->.ms2;
way(r.routes)["public_transport"~"^platform(_entry_only|_exit_only)?$"]->.ms3;
(.ms1; .ms2; .ms3;)->.memberStops;
.memberStops out body center;`;

export function buildQuery({
  lat,
  lon,
  radius,
  withMemberStops = true,
}: {
  lat: number;
  lon: number;
  radius: number;
  withMemberStops?: boolean;
}): string {
  const around = `around:${Math.round(radius)},${lat.toFixed(6)},${lon.toFixed(6)}`;
  return `[out:json][timeout:90];
(
  node["highway"="bus_stop"](${around});
  node["public_transport"~"^(platform|stop_position)$"]["bus"~"yes|trolleybus"](${around});
  way["public_transport"="platform"]["bus"~"yes|trolleybus"](${around});
)->.stops;
(
  rel(bn.stops)["type"="route"]["route"~"bus|trolleybus"];
  rel(bw.stops)["type"="route"]["route"~"bus|trolleybus"];
)->.routes;
.stops out center;
.routes out body geom;
${withMemberStops ? MEMBER_STOPS_Q : ''}
`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function requestOnce(
  mirror: OverpassMirror,
  query: string,
  outerSignal?: AbortSignal,
): Promise<RawData> {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, mirror.timeoutMs);
  const onOuterAbort = () => ctrl.abort();
  outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
  try {
    const res = await fetch(mirror.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Accept: 'application/json',
      },
      body: 'data=' + encodeURIComponent(query),
      signal: ctrl.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error('返回内容不是 JSON');
    }
    const data = json as RawData | null;
    if (!data || !Array.isArray(data.elements)) throw new Error('响应缺少 elements');
    // Overpass 超时/限流时也会带上已查到的部分结果，不能把残缺数据当成成功缓存
    if (
      data.remark &&
      (/error|timed?\s*out|timeout|too many requests/i.test(data.remark) || data.elements.length === 0)
    ) {
      throw new Error(String(data.remark).slice(0, 160));
    }
    return data;
  } catch (err) {
    if (outerSignal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (timedOut) throw new Error(`等待超过 ${Math.round(mirror.timeoutMs / 1000)} 秒`);
    throw err;
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * 依次尝试各镜像，最多两轮。
 */
async function requestWithMirrors(
  query: string,
  mirrors: OverpassMirror[],
  { signal, onProgress, retryDelayMs = 3000 }: QueryOptions,
): Promise<OverpassResult> {
  const startedAll = performance.now();
  const errors: string[] = [];
  let attempt = 0;
  for (let round = 1; round <= 2; round++) {
    for (const mirror of mirrors) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      attempt++;
      onProgress?.({ mirror: mirror.name, attempt, round });
      try {
        const data = await requestOnce(mirror, query, signal);
        return { data, mirror: mirror.name, elapsedMs: Math.round(performance.now() - startedAll), query };
      } catch (err) {
        if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw new DOMException('Aborted', 'AbortError');
        }
        errors.push(`${mirror.name}: ${errMessage(err)}`);
      }
    }
    if (round === 1) await sleep(retryDelayMs, signal);
  }
  throw new OverpassError(
    `所有 Overpass 镜像都失败了（共 ${attempt} 次尝试）：${errors.slice(-4).join('；')}`,
    errors,
  );
}

/**
 * 先试扩展查询（带全程站点），所有镜像都失败就退回基础查询。
 * 这样即使扩展语法在某个镜像上不被接受，应用依然能正常出图（只是没有全程站点）。
 */
async function queryWithFallback(
  buildFull: () => string,
  buildBasic: () => string,
  mirrors: OverpassMirror[],
  opts: QueryOptions,
): Promise<OverpassResult> {
  try {
    return await requestWithMirrors(buildFull(), mirrors, opts);
  } catch (err) {
    if (opts?.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
    console.warn('[overpass] 扩展查询失败，退回基础查询：', errMessage(err));
    const res = await requestWithMirrors(buildBasic(), mirrors, opts);
    res.partialStops = true; // 标记：这份数据没有全程站点
    return res;
  }
}

export async function queryOverpass({
  lat,
  lon,
  radius,
  signal,
  onProgress,
}: {
  lat: number;
  lon: number;
  radius: number;
  signal?: AbortSignal;
  onProgress?: (p: QueryProgress) => void;
}): Promise<OverpassResult> {
  const opts: QueryOptions = { signal, onProgress };
  return queryWithFallback(
    () => buildQuery({ lat, lon, radius }),
    () => buildQuery({ lat, lon, radius, withMemberStops: false }),
    OVERPASS_MIRRORS,
    opts,
  );
}

/** 一次拉下整个城市城区的公交站 + 线路关系（几何完整），供本地长期复用 */
export function buildCityQuery({
  bbox,
  withMemberStops = true,
}: {
  bbox: BBox;
  withMemberStops?: boolean;
}): string {
  const [s, w, n, e] = bbox;
  const area = `${s},${w},${n},${e}`;
  return `[out:json][timeout:240];
(
  node["highway"="bus_stop"](${area});
  node["public_transport"~"^(platform|stop_position)$"]["bus"~"yes|trolleybus"](${area});
  way["public_transport"="platform"]["bus"~"yes|trolleybus"](${area});
)->.stops;
(
  rel(bn.stops)["type"="route"]["route"~"bus|trolleybus"];
  rel(bw.stops)["type"="route"]["route"~"bus|trolleybus"];
)->.routes;
.stops out center;
.routes out body geom;
${withMemberStops ? MEMBER_STOPS_Q : ''}
`;
}

export async function queryCityOverpass({
  city,
  signal,
  onProgress,
}: {
  city: { bbox: BBox };
  signal?: AbortSignal;
  onProgress?: (p: QueryProgress) => void;
}): Promise<OverpassResult> {
  const opts: QueryOptions = { signal, onProgress, retryDelayMs: 5000 };
  return queryWithFallback(
    () => buildCityQuery({ bbox: city.bbox }),
    () => buildCityQuery({ bbox: city.bbox, withMemberStops: false }),
    CITY_MIRRORS,
    opts,
  );
}
