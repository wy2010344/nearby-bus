/**
 * 把 Overpass 原始 JSON 整理成画图 / 列表需要的模型：
 *   stops  —— 半径内的站点（含距离、经过的线路 key）
 *   lines  —— 按线路编号合并后的线路（合并上下行、多条 route 关系）
 *             每条线路带：颜色（后填）、分段几何、经过的半径内站点、共享 way（用于冲突着色）
 */

export function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371008.8;
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

const round5 = (v) => Math.round(v * 1e5) / 1e5;
const BUS_ROUTE = /^(bus|trolleybus|share_taxi|minibus)$/i;

function cleanText(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

const REL_TAG_KEYS = ['type', 'route', 'ref', 'name', 'from', 'to'];
const toMicro = (v) => Math.round(v * 1e5);

/**
 * 把 Overpass 原始 JSON 压成紧凑存储格式（用于 IndexedDB 长期缓存，体积约省 55–60%）：
 *   - 站点：只留 type/id/lat/lon 和 name
 *   - 线路关系：只留 type/route/ref/name/from/to 这几个标签
 *   - 成员：['n', ref] / ['w', ref] / ['w', ref, 扁平整数几何]
 *     几何按 1e-5 度（约 1 m）取整并压平成 [lon,lat,lon,lat,...]
 * buildModel 同时兼容原始格式和紧凑格式。
 */
export function compactRaw(raw) {
  const elements = [];
  for (const el of raw?.elements ?? []) {
    if (el.type === 'relation') {
      const src = el.tags || {};
      const tags = {};
      for (const k of REL_TAG_KEYS) if (src[k] != null) tags[k] = src[k];
      const members = [];
      for (const m of el.members || []) {
        if (Array.isArray(m)) {
          if (m[0] === 'w') members.push(m[2] ? ['w', m[1], m[2]] : ['w', m[1]]);
          else if (m[0] === 'n') members.push(['n', m[1]]);
          continue;
        }
        if (m?.type === 'way') {
          let geom;
          const g = m.geometry;
          if (Array.isArray(g) && g.length > 1) {
            const flat = [];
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
          members.push(geom ? ['w', m.ref, geom] : ['w', m.ref]);
        } else if (m?.type === 'node') {
          members.push(['n', m.ref]);
        }
      }
      elements.push({ type: 'relation', id: el.id, tags, members });
    } else if (el.type === 'node' || el.type === 'way') {
      const sLat = el.lat ?? el.center?.lat;
      const sLon = el.lon ?? el.center?.lon;
      if (typeof sLat !== 'number' || typeof sLon !== 'number') continue;
      const stop = { type: el.type, id: el.id, lat: sLat, lon: sLon };
      if (el.tags?.name) stop.tags = { name: el.tags.name };
      elements.push(stop);
    }
  }
  return { elements };
}

/** 整座城市数据下载后的规模摘要（全城站点 / 合并线路 / 路径关系数） */
export function summarizeRaw(raw) {
  let stopCount = 0;
  let routeCount = 0;
  const keys = new Set();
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
 * @param {any} raw Overpass JSON（elements: 站点 + route relation；也支持 compactRaw 的紧凑格式）
 * @param {{lat: number, lon: number, radius: number}} center
 */
export function buildModel(raw, { lat, lon, radius }) {
  const stops = [];
  const stopByKey = new Map();

  for (const el of raw?.elements ?? []) {
    if (el.type !== 'node' && el.type !== 'way') continue;
    const sLat = el.lat ?? el.center?.lat;
    const sLon = el.lon ?? el.center?.lon;
    if (typeof sLat !== 'number' || typeof sLon !== 'number') continue;
    const key = (el.type === 'node' ? 'n' : 'w') + el.id;
    if (stopByKey.has(key)) continue;
    const dist = Math.round(haversine(lat, lon, sLat, sLon));
    const stop = {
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
  }
  stops.sort((a, b) => a.dist - b.dist || a.name.localeCompare(b.name, 'zh-Hans-CN'));

  const lineMap = new Map();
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
        wayIds: new Set(),
        stopKeySet: new Set(),
        stopKeys: [],
        relIds: [],
        color: null,
      };
      lineMap.set(key, line);
    }
    if (!line.ref && ref) line.ref = ref;
    if (fullName && !line.names.includes(fullName)) line.names.push(fullName);
    line.relIds.push(el.id);

    const relSegs = [];
    const orderedStopKeys = [];
    for (const m of el.members || []) {
      const tuple = Array.isArray(m);
      const mtype = tuple ? m[0] : m.type; // 'w' / 'n' 或 'way' / 'node'
      const ref = tuple ? m[1] : m.ref;
      if (mtype === 'way' || mtype === 'w') {
        line.wayIds.add(ref);
        const stopKey = 'w' + ref;
        if (stopByKey.get(stopKey)?.inRadius && !orderedStopKeys.includes(stopKey)) {
          orderedStopKeys.push(stopKey);
        }
        const g = tuple ? m[2] : m.geometry;
        if (Array.isArray(g) && g.length > 1) {
          const pts = [];
          const addPoint = (lonRaw, latRaw) => {
            if (typeof lonRaw !== 'number' || typeof latRaw !== 'number') return;
            const lo = round5(lonRaw);
            const la = round5(latRaw);
            const prev = pts[pts.length - 1];
            if (!prev || prev[0] !== lo || prev[1] !== la) pts.push([lo, la]);
          };
          if (typeof g[0] === 'number') {
            // 紧凑格式：扁平微度整数 [lon,lat,lon,lat,...]
            for (let i = 0; i + 1 < g.length; i += 2) addPoint(g[i] / 1e5, g[i + 1] / 1e5);
          } else {
            for (const p of g) addPoint(p?.lon, p?.lat);
          }
          if (pts.length > 1) relSegs.push(pts);
        }
      } else if (mtype === 'node' || mtype === 'n') {
        const stopKey = 'n' + ref;
        if (stopByKey.get(stopKey)?.inRadius && !orderedStopKeys.includes(stopKey)) {
          orderedStopKeys.push(stopKey);
        }
      }
    }

    const from = cleanText(t.from);
    const to = cleanText(t.to);
    let dir = '';
    if (from && to) dir = `${from} → ${to}`;
    else if (/[：:]/.test(fullName)) dir = cleanText(fullName.replace(/^[^：:]*[：:]\s*/, ''));

    line.dirs.push({
      relId: el.id,
      dir,
      from,
      to,
      segCount: relSegs.length,
      stopKeys: orderedStopKeys,
    });
    for (const seg of relSegs) line.segments.push(seg);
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
 * @param {ReturnType<typeof buildModel>['lines']} lines
 * @returns {Map<string, Set<string>>}
 */
export function buildConflictGraph(lines) {
  const graph = new Map(lines.map((l) => [l.key, new Set()]));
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
        graph.get(a.key).add(b.key);
        graph.get(b.key).add(a.key);
      }
    }
  }
  return graph;
}
