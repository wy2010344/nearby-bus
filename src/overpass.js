/**
 * Overpass API 查询层。
 *
 * 一次请求拿回三样东西：
 *   1. 半径内的公交站点（node: highway=bus_stop / public_transport=platform|stop_position；way: public_transport=platform）
 *   2. 成员里包含这些站点的公交线路关系（type=route, route=bus|trolleybus）
 *   3. 这些线路关系成员的完整几何（out body geom），用于画线
 *
 * 公共 Overpass 实例经常 502 / 超时，所以按镜像顺序尝试、整体再重试一轮。
 */

export const OVERPASS_MIRRORS = [
  { name: 'overpass-api.de', url: 'https://overpass-api.de/api/interpreter', timeoutMs: 95_000 },
  { name: 'maps.mail.ru', url: 'https://maps.mail.ru/osm/tools/overpass/api/interpreter', timeoutMs: 40_000 },
  { name: 'overpass.kumi.systems', url: 'https://overpass.kumi.systems/api/interpreter', timeoutMs: 35_000 },
  { name: 'overpass.private.coffee', url: 'https://overpass.private.coffee/api/interpreter', timeoutMs: 35_000 },
];

// 全市下载比按点查询大几十倍（例如北京城区约 60 MB），超时放宽，优先用较稳的镜像
const CITY_MIRRORS = [
  { ...OVERPASS_MIRRORS[1], timeoutMs: 260_000 },
  { ...OVERPASS_MIRRORS[0], timeoutMs: 260_000 },
  { ...OVERPASS_MIRRORS[2], timeoutMs: 180_000 },
  { ...OVERPASS_MIRRORS[3], timeoutMs: 180_000 },
];

export class OverpassError extends Error {
  constructor(message, attempts) {
    super(message);
    this.name = 'OverpassError';
    this.attempts = attempts;
  }
}

export function buildQuery({ lat, lon, radius }) {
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
`;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function requestOnce(mirror, query, outerSignal) {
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
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error('返回内容不是 JSON');
    }
    if (!json || !Array.isArray(json.elements)) throw new Error('响应缺少 elements');
    // Overpass 超时/限流时也会带上已查到的部分结果，不能把残缺数据当成成功缓存
    if (json.remark && (/error|timed?\s*out|timeout|too many requests/i.test(json.remark) || json.elements.length === 0)) {
      throw new Error(String(json.remark).slice(0, 160));
    }
    return json;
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
 * @param {object} o
 * @param {number} o.lat
 * @param {number} o.lon
 * @param {number} o.radius
 * @param {AbortSignal} [o.signal]
 * @param {(p: {mirror: string, attempt: number, round: number}) => void} [o.onProgress]
 * @returns {Promise<{data: any, mirror: string, elapsedMs: number, query: string}>}
 */
async function requestWithMirrors(query, mirrors, { signal, onProgress, retryDelayMs = 3000 }) {
  const startedAll = performance.now();
  const errors = [];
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
        if (signal?.aborted || err?.name === 'AbortError') throw new DOMException('Aborted', 'AbortError');
        errors.push(`${mirror.name}: ${err?.message || err}`);
      }
    }
    if (round === 1) await sleep(retryDelayMs, signal);
  }
  throw new OverpassError(
    `所有 Overpass 镜像都失败了（共 ${attempt} 次尝试）：${errors.slice(-4).join('；')}`,
    errors,
  );
}

export async function queryOverpass({ lat, lon, radius, signal, onProgress }) {
  const query = buildQuery({ lat, lon, radius });
  return requestWithMirrors(query, OVERPASS_MIRRORS, { signal, onProgress });
}

/** 一次拉下整个城市城区的公交站 + 线路关系（几何完整），供本地长期复用 */
export function buildCityQuery({ bbox }) {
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
`;
}

export async function queryCityOverpass({ city, signal, onProgress }) {
  const query = buildCityQuery({ bbox: city.bbox });
  return requestWithMirrors(query, CITY_MIRRORS, { signal, onProgress, retryDelayMs: 5000 });
}
