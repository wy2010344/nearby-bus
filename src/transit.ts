/**
 * 把 Overpass 原始 JSON 整理成画图 / 列表需要的模型：
 *   stops  —— 半径内的站点（含距离、经过的线路 key）
 *   lines  —— 按线路编号合并后的线路（合并上下行、多条 route 关系）
 *             每条线路带：颜色（后填）、分段几何、经过的半径内站点、共享 way（用于冲突着色）
 */
import type {
  AlongStop,
  CompactMemberTuple,
  Line,
  LineDir,
  LonLat,
  MemberStop,
  Model,
  RawData,
  RawElement,
  RawMember,
  RawMemberObject,
  RawSummary,
  Stop,
} from './types.ts';

export function haversine(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371008.8;
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

const round5 = (v: number) => Math.round(v * 1e5) / 1e5;
const BUS_ROUTE = /^(bus|trolleybus|share_taxi|minibus)$/i;

/** 读 way 几何（兼容原始 Overpass 点对象和紧凑格式的扁平微度整数）→ 去重后的 [lon,lat] 列表 */
function readWayPts(g: unknown): LonLat[] {
  const pts: LonLat[] = [];
  const addPoint = (lonRaw: unknown, latRaw: unknown) => {
    if (typeof lonRaw !== 'number' || typeof latRaw !== 'number') return;
    const lo = round5(lonRaw);
    const la = round5(latRaw);
    const prev = pts[pts.length - 1];
    if (!prev || prev[0] !== lo || prev[1] !== la) pts.push([lo, la]);
  };
  if (Array.isArray(g) && g.length > 1) {
    if (typeof g[0] === 'number') {
      // 紧凑格式：扁平微度整数 [lon,lat,lon,lat,...]
      const flat = g as number[];
      for (let i = 0; i + 1 < flat.length; i += 2) addPoint(flat[i] / 1e5, flat[i + 1] / 1e5);
    } else {
      for (const p of g as Array<{ lon?: number; lat?: number }>) addPoint(p?.lon, p?.lat);
    }
  }
  return pts;
}

interface ProjectionHit {
  wi: number;
  si: number;
  t: number;
  dist: number;
  pt?: LonLat;
}

/**
 * 把一个站点投影到线路路径上（取最近点），返回它在路径中的位置：
 *   { wi: way 下标, si: 该 way 内第几段, t: 段内比例, dist: 距路径米数, pt: 投影点 [lon,lat] }
 * 投影位置按 (wi, si, t) 排序，就是线路的行驶顺序。
 */
function projectOnRoute(
  stop: { lat: number; lon: number },
  ways: Array<{ ref: number; pts: LonLat[] }>,
): ProjectionHit | null {
  const cos = Math.cos((stop.lat * Math.PI) / 180);
  const mx = cos * 111320;
  const my = 111320;
  let best: ProjectionHit | null = null;
  for (let wi = 0; wi < ways.length; wi++) {
    const pts = ways[wi].pts;
    for (let si = 0; si < pts.length - 1; si++) {
      const ax = (pts[si][0] - stop.lon) * mx;
      const ay = (pts[si][1] - stop.lat) * my;
      const bx = (pts[si + 1][0] - stop.lon) * mx;
      const by = (pts[si + 1][1] - stop.lat) * my;
      const dx = bx - ax;
      const dy = by - ay;
      const l2 = dx * dx + dy * dy;
      let t = l2 > 0 ? -(ax * dx + ay * dy) / l2 : 0;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      const dist = Math.hypot(ax + t * dx, ay + t * dy);
      if (!best || dist < best.dist - 1e-9) best = { wi, si, t, dist };
    }
  }
  if (!best) return null;
  const a = ways[best.wi].pts[best.si];
  const b = ways[best.wi].pts[best.si + 1];
  best.pt = [round5(a[0] + (b[0] - a[0]) * best.t), round5(a[1] + (b[1] - a[1]) * best.t)];
  return best;
}

function cleanText(s: unknown): string {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

const REL_TAG_KEYS = ['type', 'route', 'ref', 'name', 'from', 'to'];
const toMicro = (v: number) => Math.round(v * 1e5);

/**
 * 把 Overpass 原始 JSON 压成紧凑存储格式（用于 IndexedDB 长期缓存，体积约省 55–60%）：
 *   - 站点：只留 type/id/lat/lon 和 name
 *   - 线路关系：只留 type/route/ref/name/from/to 这几个标签
 *   - 成员：['n', ref] / ['w', ref] / ['w', ref, 扁平整数几何]
 *     几何按 1e-5 度（约 1 m）取整并压平成 [lon,lat,lon,lat,...]
 * buildModel 同时兼容原始格式和紧凑格式。
 */
export function compactRaw(raw: RawData | null | undefined): RawData {
  const elements: RawElement[] = [];
  for (const el of raw?.elements ?? []) {
    if (el.type === 'relation') {
      const src = el.tags || {};
      const tags: Record<string, string | undefined> = {};
      for (const k of REL_TAG_KEYS) if (src[k] != null) tags[k] = src[k];
      const members: RawMember[] = [];
      for (const m of el.members || []) {
        if (Array.isArray(m)) {
          if (m[0] === 'w') {
            members.push((m[2] ? ['w', m[1], m[2]] : ['w', m[1]]) as CompactMemberTuple);
          } else if (m[0] === 'n') {
            members.push((m[2] ? ['n', m[1], m[2]] : ['n', m[1]]) as CompactMemberTuple);
          }
          continue;
        }
        if (m?.type === 'way') {
          let geom: number[] | undefined;
          const g = m.geometry;
          if (Array.isArray(g) && g.length > 1) {
            const flat: number[] = [];
            let prevLon = NaN;
            let prevLat = NaN;
            for (const p of g) {
              if (typeof p?.lat !== 'number' || typeof p?.lon !== 'number') continue;
              const lon = toMicro(p.lon);
              const lat = toMicro(p.lat);
              if (lon === prevLon && lat === prevLat) continue;
              flat.push(lon, lat);
              prevLon = lon;
              prevLat = lat;
            }
            if (flat.length >= 4) geom = flat;
          }
          members.push((geom ? ['w', m.ref, geom] : ['w', m.ref]) as CompactMemberTuple);
        } else if (m?.type === 'node') {
          // 沿边停靠的站点成员自带坐标时，压成 ['n', ref, [lon, lat]]（微度整数）保留下来，
          // 否则紧凑存储后半径外的沿途站点会全部丢失（只剩半径内节点元素）
          const role = String(m.role || '');
          if (/^(stop|platform)/.test(role) && typeof m.lat === 'number' && typeof m.lon === 'number') {
            members.push(['n', m.ref, [toMicro(m.lon), toMicro(m.lat)]] as CompactMemberTuple);
          } else {
            members.push(['n', m.ref]);
          }
        }
      }
      elements.push({ type: 'relation', id: el.id, tags, members });
    } else if (el.type === 'node' || el.type === 'way') {
      const sLat = el.lat ?? el.center?.lat;
      const sLon = el.lon ?? el.center?.lon;
      if (typeof sLat !== 'number' || typeof sLon !== 'number') continue;
      const stop: RawElement = { type: el.type, id: el.id, lat: sLat, lon: sLon };
      if (el.tags?.name) stop.tags = { name: el.tags.name };
      elements.push(stop);
    }
  }
  return { elements };
}

/** 整座城市数据下载后的规模摘要（全城站点 / 合并线路 / 路径关系数） */
export function summarizeRaw(raw: RawData | null | undefined): RawSummary {
  let stopCount = 0;
  let routeCount = 0;
  const keys = new Set<string>();
  for (const el of raw?.elements ?? []) {
    if (el.type === 'node' || el.type === 'way') {
      stopCount++;
      continue;
    }
    if (el.type !== 'relation') continue;
    const t = el.tags || {};
    if (t.type !== 'route' || !BUS_ROUTE.test(t.route || '')) continue;
    routeCount++;
    const ref = cleanText(t.ref);
    const fullName = cleanText(t.name);
    const head = fullName ? cleanText(fullName.split(/[：:]/)[0]) : '';
    keys.add(ref || head || `r${el.id}`);
  }
  return { stopCount, lineCount: keys.size, routeCount };
}

/**
 * 关系成员里的站点（沿途站）：
 *   - 元素表里能查到的（半径内 / 新查询补回来的）→ 有名字和坐标
 *   - 原始 Overpass 响应里，成员自带 role=stop/platform 且带坐标的 → 有坐标、名字可能没有
 */
function collectMemberStops(
  members: RawMember[] | undefined,
  stopByKey: Map<string, Stop>,
  center: { lat: number; lon: number },
): MemberStop[] {
  const out: MemberStop[] = [];
  const seen = new Set<string>();
  for (const m of members || []) {
    const tuple = Array.isArray(m);
    const obj = m as RawMemberObject;
    const mtype = tuple ? (m as CompactMemberTuple)[0] : obj.type; // 'w' / 'n' 或 'way' / 'node'
    if (mtype !== 'way' && mtype !== 'w' && mtype !== 'node' && mtype !== 'n') continue;
    const mref = tuple ? (m as CompactMemberTuple)[1] : obj.ref;
    const stopKey = (mtype === 'way' || mtype === 'w' ? 'w' : 'n') + mref;
    if (seen.has(stopKey)) continue;
    const st = stopByKey.get(stopKey);
    if (st) {
      seen.add(stopKey);
      out.push({
        key: stopKey,
        name: st.name,
        lat: st.lat,
        lon: st.lon,
        dist: st.dist,
        inRadius: st.inRadius,
        named: true,
      });
      continue;
    }
    // 紧凑格式：['n', ref, [lon, lat]]（微度整数）带上了沿途站点坐标；其它元组没有 role / 坐标
    if (tuple) {
      const arr = (m as CompactMemberTuple)[2];
      if (mtype === 'n' && Array.isArray(arr) && arr.length >= 2) {
        const lon = arr[0] / 1e5;
        const lat = arr[1] / 1e5;
        if (Number.isFinite(lat) && Number.isFinite(lon)) {
          seen.add(stopKey);
          out.push({
            key: stopKey,
            name: '',
            lat,
            lon,
            dist: Math.round(haversine(center.lat, center.lon, lat, lon)),
            inRadius: false,
            named: false,
          });
        }
      }
      continue;
    }
    const role = String(obj.role || '');
    if (!/^(stop|platform)/.test(role)) continue;
    let lat: number | null = null;
    let lon: number | null = null;
    if (mtype === 'node' && typeof obj.lat === 'number' && typeof obj.lon === 'number') {
      lat = obj.lat;
      lon = obj.lon;
    } else if (mtype === 'way' && Array.isArray(obj.geometry) && obj.geometry.length) {
      let sx = 0;
      let sy = 0;
      for (const p of obj.geometry) {
        sx += p.lon;
        sy += p.lat;
      }
      lat = sy / obj.geometry.length;
      lon = sx / obj.geometry.length;
    }
    if (lat == null || lon == null) continue;
    seen.add(stopKey);
    out.push({
      key: stopKey,
      name: '',
      lat,
      lon,
      dist: Math.round(haversine(center.lat, center.lon, lat, lon)),
      inRadius: false,
      named: false,
    });
  }
  return out;
}

/**
 * @param raw Overpass JSON（elements: 站点 + route relation；也支持 compactRaw 的紧凑格式）
 * @param center 查询中心与半径
 */
export function buildModel(
  raw: RawData | null | undefined,
  { lat, lon, radius }: { lat: number; lon: number; radius: number },
): Model {
  const stops: Stop[] = [];
  const stopByKey = new Map<string, Stop>();
  let outsideStopCount = 0; // 半径之外的站点数量：新版查询会把线路全程的站点一起带回来

  for (const el of raw?.elements ?? []) {
    if (el.type !== 'node' && el.type !== 'way') continue;
    const sLat = el.lat ?? el.center?.lat;
    const sLon = el.lon ?? el.center?.lon;
    if (typeof sLat !== 'number' || typeof sLon !== 'number') continue;
    const key = (el.type === 'node' ? 'n' : 'w') + el.id;
    if (stopByKey.has(key)) continue;
    const dist = Math.round(haversine(lat, lon, sLat, sLon));
    const stop: Stop = {
      key,
      name: cleanText(el.tags?.name) || '未命名站点',
      lat: sLat,
      lon: sLon,
      dist,
      inRadius: dist <= radius + 1,
      lines: [],
    };
    stops.push(stop);
    stopByKey.set(key, stop);
    if (!stop.inRadius) outsideStopCount++;
  }
  stops.sort((a, b) => a.dist - b.dist || a.name.localeCompare(b.name, 'zh-Hans-CN'));

  const lineMap = new Map<string, Line>();
  let routeCount = 0;

  for (const el of raw?.elements ?? []) {
    if (el.type !== 'relation') continue;
    const t = el.tags || {};
    if (t.type !== 'route' || !BUS_ROUTE.test(t.route || '')) continue;
    routeCount++;

    const fullName = cleanText(t.name);
    const ref = cleanText(t.ref);
    const head = fullName ? cleanText(fullName.split(/[：:]/)[0]) : '';
    const key = ref || head || `r${el.id}`;

    let line = lineMap.get(key);
    if (!line) {
      line = {
        key,
        ref,
        badge: ref || head || key,
        title: head || ref || fullName || `relation ${el.id}`,
        names: [],
        dirs: [],
        segments: [],
        wayIds: new Set<string>(),
        stopKeySet: new Set<string>(),
        stopKeys: [],
        relIds: [],
        color: '',
        displayStopKeys: [],
        offset: [0, 0],
      };
      lineMap.set(key, line);
    }
    if (!line.ref && ref) line.ref = ref;
    if (fullName && !line.names.includes(fullName)) line.names.push(fullName);
    line.relIds.push(el.id);

    // 这个方向关系里的所有站点成员（半径内外的都要，沿途站点要用）
    const memberStops = collectMemberStops(el.members, stopByKey, { lat, lon });
    const memberKeys = memberStops.filter((s) => s.inRadius).map((s) => s.key);

    const from = cleanText(t.from);
    const to = cleanText(t.to);
    let dir = '';
    if (from && to) dir = `${from} → ${to}`;
    else if (/[：:]/.test(fullName)) dir = cleanText(fullName.replace(/^[^：:]*[：:]\s*/, ''));

    // 半径内没有这个方向的站点：不画该方向任何轨迹
    if (!memberKeys.length) {
      const emptyDir: LineDir = {
        relId: el.id,
        dir,
        from,
        to,
        segCount: 0,
        stopKeys: [],
        segRange: null,
        allStops: [],
      };
      line.dirs.push(emptyDir);
      continue;
    }

    // 收集路径几何：成员顺序即行驶顺序，way 的首尾按相邻关系对齐（必要时翻转几何方向）
    const routeWays: Array<{ ref: number; pts: LonLat[] }> = [];
    for (const m of el.members || []) {
      const tuple = Array.isArray(m);
      const mtype = tuple ? (m as CompactMemberTuple)[0] : (m as RawMemberObject).type;
      if (mtype !== 'way' && mtype !== 'w') continue;
      const mref = tuple ? (m as CompactMemberTuple)[1] : (m as RawMemberObject).ref;
      const pts = readWayPts(tuple ? (m as CompactMemberTuple)[2] : (m as RawMemberObject).geometry);
      if (pts.length > 1) routeWays.push({ ref: mref, pts });
    }
    for (let i = 1; i < routeWays.length; i++) {
      const prevEnd = routeWays[i - 1].pts[routeWays[i - 1].pts.length - 1];
      const pts = routeWays[i].pts;
      const dStart = (pts[0][0] - prevEnd[0]) ** 2 + (pts[0][1] - prevEnd[1]) ** 2;
      const dEnd = (pts[pts.length - 1][0] - prevEnd[0]) ** 2 + (pts[pts.length - 1][1] - prevEnd[1]) ** 2;
      if (dEnd < dStart) pts.reverse();
    }

    // 站点成员投影到路径上，按行驶方向排序（沿途站点的先后就是它在路上的位置）
    const positioned: Array<{ ms: MemberStop; hit: ProjectionHit }> = [];
    for (const ms of memberStops) {
      const hit = projectOnRoute(ms, routeWays);
      if (hit) positioned.push({ ms, hit });
    }
    positioned.sort((a, b) => a.hit.wi - b.hit.wi || a.hit.si - b.hit.si || a.hit.t - b.hit.t);

    const orderedStopKeys = positioned.length
      ? positioned.filter((p) => p.ms.inRadius).map((p) => p.ms.key)
      : [...memberKeys];
    // 半径内的站点（按行驶顺序）：决定画哪一段轨迹
    const inRadiusPositioned = positioned.filter((p) => p.ms.inRadius);
    // 全程站点（含半径外的），带名字与坐标，供线路详情里列出沿途站
    // drawn：是否落在「已绘制的驶出段」上（驶入侧那一段本来就不画，标出来免得画成孤点）
    const firstHit = inRadiusPositioned.length ? inRadiusPositioned[0].hit : null;
    const allStops: AlongStop[] = positioned.map((p) => ({
      key: p.ms.key,
      name: p.ms.name,
      lat: p.ms.lat,
      lon: p.ms.lon,
      dist: p.ms.dist,
      inRadius: p.ms.inRadius,
      named: p.ms.named,
      pathDist: Math.round(p.hit.dist),
      drawn: firstHit
        ? p.hit.wi > firstHit.wi ||
          (p.hit.wi === firstHit.wi &&
            (p.hit.si > firstHit.si || (p.hit.si === firstHit.si && p.hit.t >= firstHit.t)))
        : true,
    }));
    // 几何缺失（例如只标了站点成员没有 way）时没法截断，但仍保留站点引用
    if (!routeWays.length) {
      const segCount = 0;
      const noGeomDir: LineDir = {
        relId: el.id,
        dir,
        from,
        to,
        segCount,
        stopKeys: orderedStopKeys,
        segRange: null,
        allStops,
      };
      line.dirs.push(noGeomDir);
      for (const sk of orderedStopKeys) {
        if (!line.stopKeySet.has(sk)) {
          line.stopKeySet.add(sk);
          line.stopKeys.push(sk);
        }
      }
      continue;
    }

    // 只画“从半径内最先经过的站出发 → 终点”的轨迹：
    // 截掉驶入该站之前的路径（进站轨迹不展示），保留从投影点起的后半段。
    const relSegs: LonLat[][] = [];
    const keptWayIds = new Set<number>();
    const segStart = line.segments.length;
    if (inRadiusPositioned.length) {
      const first = inRadiusPositioned[0].hit;
      for (let wi = first.wi; wi < routeWays.length; wi++) {
        const w = routeWays[wi];
        keptWayIds.add(w.ref);
        const pts: LonLat[] = [];
        if (wi === first.wi) {
          let prev = first.pt as LonLat;
          pts.push(prev);
          for (let j = first.si + 1; j < w.pts.length; j++) {
            const q = w.pts[j];
            if (q[0] !== prev[0] || q[1] !== prev[1]) {
              pts.push(q);
              prev = q;
            }
          }
        } else {
          for (const q of w.pts) {
            const prev = pts[pts.length - 1];
            if (!prev || prev[0] !== q[0] || prev[1] !== q[1]) pts.push(q);
          }
        }
        if (pts.length > 1) relSegs.push(pts);
      }
    }

    for (const seg of relSegs) line.segments.push(seg);
    line.dirs.push({
      relId: el.id,
      dir,
      from,
      to,
      segCount: relSegs.length,
      stopKeys: orderedStopKeys,
      // 全程站点（含半径外），按行驶顺序
      allStops,
      // 该方向在 line.segments 里的段范围 [start, end)；null 表示没有可画的几何
      segRange: relSegs.length ? [segStart, line.segments.length] : null,
    });
    for (const wref of keptWayIds) line.wayIds.add(String(wref));
    for (const sk of orderedStopKeys) {
      if (!line.stopKeySet.has(sk)) {
        line.stopKeySet.add(sk);
        line.stopKeys.push(sk);
      }
    }
  }

  // 全市数据里绝大多数线路不经过当前半径：只保留真正停靠范围内站点的线路
  const lines = [...lineMap.values()].filter((l) => l.stopKeys.length > 0);
  for (const line of lines) {
    for (const sk of line.stopKeys) {
      const st = stopByKey.get(sk);
      if (st && !st.lines.includes(line.key)) st.lines.push(line.key);
    }
  }
  // 城市级数据里会有全城站台：这里按当前半径裁剪，只保留有线路经过的站点
  // （OSM 里也有些孤立站台没被任何 route 关系引用）
  const keptStops = stops.filter((s) => s.inRadius && s.lines.length > 0);
  stops.length = 0;
  stops.push(...keptStops);

  // 线路排序：按编号自然序（1路、2路、K1路、Z53路……）
  lines.sort(
    (a, b) =>
      a.badge.localeCompare(b.badge, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }) ||
      a.key.localeCompare(b.key),
  );

  let pointCount = 0;
  let segmentCount = 0;
  for (const l of lines) {
    segmentCount += l.segments.length;
    for (const s of l.segments) pointCount += s.length;
  }

  return {
    center: { lat, lon },
    radius,
    stops,
    lines,
    // 数据里是否带了半径外的站点（= 新版查询的完整沿途站点）
    hasFullStopData: outsideStopCount > 0,
    stats: {
      stopCount: stops.length,
      lineCount: lines.length,
      routeCount,
      segmentCount,
      pointCount,
    },
  };
}

/**
 * 冲突图：两条线路若共享同一段道路（way）或停靠同一站点，就算“相邻”，配色时尽量拉开。
 */
export function buildConflictGraph(lines: Line[]): Map<string, Set<string>> {
  const graph = new Map<string, Set<string>>(lines.map((l) => [l.key, new Set<string>()]));
  const ways = lines.map((l) => l.wayIds);
  for (let i = 0; i < lines.length; i++) {
    for (let j = i + 1; j < lines.length; j++) {
      const a = lines[i];
      const b = lines[j];
      let conflict = false;
      for (const w of ways[i]) {
        if (ways[j].has(w)) {
          conflict = true;
          break;
        }
      }
      if (!conflict) {
        for (const s of a.stopKeySet) {
          if (b.stopKeySet.has(s)) {
            conflict = true;
            break;
          }
        }
      }
      if (conflict) {
        graph.get(a.key)?.add(b.key);
        graph.get(b.key)?.add(a.key);
      }
    }
  }
  return graph;
}
