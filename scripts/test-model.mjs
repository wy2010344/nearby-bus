/**
 * 用内置示例快照验证纯逻辑（不依赖浏览器）：
 *   node scripts/test-model.mjs
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { buildModel, buildConflictGraph, compactRaw, summarizeRaw, haversine } from '../src/transit.ts';
import {
  gcj02ToWgs84,
  wgs84ToGcj02,
  parseAmapLineNames,
  cleanAmapStopName,
  parseAmapLineEnds,
  matchesAmapLineName,
  parseAmapPolyline,
  amapPoiId,
  parseAmapBusstops,
  buildAmapRaw,
} from '../src/amap.ts';
import { buildCityQuery } from '../src/overpass.ts';
import { CITIES, findCity } from '../src/cities.ts';
import { assignColors, makeCandidates, adaptColorForTheme, hexToOklch } from '../src/colors.ts';
import { assignOffsets, MAX_OFFSET_RADIUS } from '../src/offsets.ts';
import { clampRadius, sliderToRadius, radiusToSlider, formatRadius, SLIDER_STEPS } from '../src/radius.ts';
import { bundleModel, metersPerPixel, BUNDLE_DEFAULTS } from '../src/bundling.ts';
import { areaKey, nextCandidates, placeSelection, deriveAnchors } from '../src/selection.ts';
import { searchAll, lineMatchScore, stopMatchScore, findStopByName, findStopsByName } from '../src/search.ts';
import { buildReachGraph, computeReach, reachableStops } from '../src/reach.ts';
import { planTrip, planTripMany, forwardGap, bestForwardLeg } from '../src/trip.ts';
import { encodeView, decodeView } from '../src/share.ts';
import {
  isDayTime,
  resolveTheme,
  nextMode,
  msUntilNextSwitch,
  THEME_MODES,
  DAY_START_HOUR,
  DAY_END_HOUR,
} from '../src/theme.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const raw = JSON.parse(await readFile(resolve(root, 'scripts/fixtures/demo-raw.json'), 'utf8'));
const center = { lat: 25.0365, lon: 102.713, radius: 500 };

let failures = 0;
const check = (cond, msg) => {
  console.log(`${cond ? '  ok ' : 'FAIL '} ${msg}`);
  if (!cond) failures++;
};

const model = buildModel(raw, center);
console.log('stats:', model.stats);
check(model.stops.length > 0, '有站点');
check(model.lines.length > 0, '有线路');
check(model.lines.every((l) => l.segments.length > 0), '每条线路都有路径几何');
check(model.stops.every((s) => s.lines.length > 0), '列表里的站点都有线路经过');
check(model.stops.every((s) => s.dist <= center.radius + 5), '站点都在半径内');
check(model.lines.every((l) => l.stopKeys.length > 0), '每条线路都至少停靠一个半径内站点');
check(model.stops.every((s) => s.lines.every((k) => model.lines.some((l) => l.key === k))), '站点→线路引用有效');

const conflicts = buildConflictGraph(model.lines);
let conflictEdges = 0;
for (const set of conflicts.values()) conflictEdges += set.size;
console.log(`conflict edges: ${conflictEdges / 2}`);

const colors = assignColors(
  model.lines.map((l) => l.key),
  conflicts,
);
for (const l of model.lines) l.color = colors.get(l.key);
check(colors.size === model.lines.length, '每条线路都有颜色');
check(new Set(colors.values()).size === colors.size, '颜色互不重复');
check([...colors.values()].every((c) => /^#[0-9a-f]{6}$/.test(c)), '颜色是合法 hex');

// 同色邻近检查：冲突邻居中是否有“色相几乎一样”的
const cand = makeCandidates(Math.max(1, model.lines.length));
console.log('线路配色：');
for (const l of model.lines) {
  const nb = [...conflicts.get(l.key)].map((k) => model.lines.find((x) => x.key === k)?.color);
  console.log(`  ${l.color}  ${l.badge.padEnd(5)} ${l.title.padEnd(9)} 邻居 ${String(nb.length).padStart(2)}  段 ${String(l.segments.length).padStart(3)}  站 ${l.stopKeys.length}`);
}
check(cand.length === model.lines.length, '候选色数量匹配');

// stop 查找
const stopOf = new Map(model.stops.map((s) => [s.key, s]));
check(model.lines.every((l) => l.stopKeys.every((k) => stopOf.has(k))), '线路→站点引用有效');

// 共线偏移：每条线都有 [x,y]，且与输入顺序无关；共路段的线路对大多被横向拉开
assignOffsets(model.lines, center);
check(
  model.lines.every((l) => Array.isArray(l.offset) && l.offset.length === 2 && l.offset.every(Number.isFinite)),
  '每条线路都有合法 offset',
);
check(
  model.lines.every((l) => Math.hypot(l.offset[0], l.offset[1]) <= MAX_OFFSET_RADIUS + 1e-6),
  'offset 不超过最大半径',
);
const shuffled = [...model.lines].reverse().map((l) => ({ ...l, offset: undefined }));
assignOffsets(shuffled, center);
check(
  shuffled.every((l) => {
    const o = model.lines.find((x) => x.key === l.key).offset;
    return l.offset[0] === o[0] && l.offset[1] === o[1];
  }),
  'offset 与输入顺序无关',
);
{
  const cosLat = Math.cos((center.lat * Math.PI) / 180);
  const keyOf = (s) => {
    const a = `${s[0][0]},${s[0][1]}`;
    const b = `${s[s.length - 1][0]},${s[s.length - 1][1]}`;
    return (a < b ? `${a}|${b}` : `${b}|${a}`) + `#${s.length}`;
  };
  const segs = new Map();
  for (const l of model.lines) {
    for (const s of l.segments) {
      if (!segs.has(keyOf(s))) segs.set(keyOf(s), { keys: new Set(), seg: s });
      segs.get(keyOf(s)).keys.add(l.key);
    }
  }
  const pairs = new Map();
  for (const { keys, seg } of segs.values()) {
    if (keys.size < 2) continue;
    let ux = (seg[seg.length - 1][0] - seg[0][0]) * cosLat;
    let uy = -(seg[seg.length - 1][1] - seg[0][1]);
    const len = Math.hypot(ux, uy) || 1;
    ux /= len;
    uy /= len;
    const arr = [...keys];
    for (let i = 0; i < arr.length; i++) {
      for (let j = i + 1; j < arr.length; j++) {
        const k = arr[i] < arr[j] ? `${arr[i]}|${arr[j]}` : `${arr[j]}|${arr[i]}`;
        if (!pairs.has(k)) pairs.set(k, { w: 0, sx: 0, sy: 0 });
        const p = pairs.get(k);
        p.w += len;
        p.sx += ux * len; // 共享路段按长度加权的平均方向
        p.sy += uy * len;
      }
    }
  }
  const lineOf = new Map(model.lines.map((l) => [l.key, l]));
  let wellSep = 0;
  for (const [k, p] of pairs) {
    const [ka, kb] = k.split('|');
    const a = lineOf.get(ka).offset;
    const b = lineOf.get(kb).offset;
    const dl = Math.hypot(p.sx, p.sy) || 1;
    const nx = -p.sy / dl;
    const ny = p.sx / dl;
    const sep = Math.abs((a[0] - b[0]) * nx + (a[1] - b[1]) * ny);
    if (sep >= 2.5) wellSep++;
  }
  const ratio = pairs.size ? wellSep / pairs.size : 1;
  console.log(`共线段线路对 ${pairs.size}，横向拉开 ≥2.5px 的占 ${(ratio * 100).toFixed(1)}%`);
  check(ratio >= 0.85, '共线段线路对大多被横向错开');
}
check(new Set(model.lines.map((l) => l.offset.join(','))).size >= 8, '偏移位置足够多样');

// 集束：停靠线路收拢经过站点节点；只路过不停靠的线路绕开节点
{
  const zoom = 16.5;
  const m = buildModel(raw, center);
  assignColors(
    m.lines.map((l) => l.key),
    buildConflictGraph(m.lines),
  );
  assignOffsets(m.lines, center);
  bundleModel(m, zoom);
  const snapshot = JSON.stringify(m.lines.map((l) => l.renderSegments));
  bundleModel(m, zoom);
  check(JSON.stringify(m.lines.map((l) => l.renderSegments)) === snapshot, '集束结果确定（重复烘焙一致）');

  const mpp = metersPerPixel(center.lat, zoom);
  const clearM = BUNDLE_DEFAULTS.clearPx * mpp;
  const cos = Math.cos((center.lat * Math.PI) / 180);
  const mx = 111195 * cos;
  const my = 111195;
  const toXY = (lon, lat) => [(lon - center.lon) * mx, (lat - center.lat) * my];
  const distToXY = (seg, p) => {
    let best = Infinity;
    let prev = seg[0];
    for (let i = 1; i < seg.length; i++) {
      const cur = seg[i];
      const dx = cur[0] - prev[0];
      const dy = cur[1] - prev[1];
      const l2 = dx * dx + dy * dy;
      let t = l2 > 0 ? ((p[0] - prev[0]) * dx + (p[1] - prev[1]) * dy) / l2 : 0;
      t = Math.max(0, Math.min(1, t));
      best = Math.min(best, Math.hypot(p[0] - (prev[0] + t * dx), p[1] - (prev[1] + t * dy)));
      prev = cur;
    }
    return best;
  };
  const distToSegs = (segs, p) => {
    let best = Infinity;
    for (const seg of segs) best = Math.min(best, distToXY(seg.map((q) => toXY(q[0], q[1])), p));
    return best;
  };
  // 烘焙前：原始几何 + 像素偏移（换算成米）到节点的距离
  const preDist = (l, p) => {
    const ox = (l.offset?.[0] || 0) * mpp;
    const oy = -(l.offset?.[1] || 0) * mpp;
    let best = Infinity;
    for (const seg of l.segments) best = Math.min(best, distToXY(seg.map((q) => { const xy = toXY(q[0], q[1]); return [xy[0] + ox, xy[1] + oy]; }), p));
    return best;
  };

  check(
    m.lines.every((l) => Array.isArray(l.renderSegments) && l.renderSegments.length === l.dirs.filter((d) => d.segRange).length),
    '每个有几何的方向都生成一段集束后的折线',
  );
  check(
    m.lines.every((l) => l.renderSegments.every((seg) => seg.length >= 2 && seg.every((p) => Number.isFinite(p[0]) && Number.isFinite(p[1])))),
    '集束几何坐标有效',
  );

  // 1) 停靠该站的线路：渲染几何精确经过站点节点（同一个坐标）
  let serveMax = 0;
  for (const l of m.lines) {
    for (const s of m.stops) {
      if (!l.stopKeySet.has(s.key)) continue;
      serveMax = Math.max(serveMax, distToSegs(l.renderSegments, toXY(s.lon, s.lat)));
    }
  }
  console.log(`集束：停靠线路到站节点最大偏差 ${serveMax.toFixed(3)} m；绕行半径 ${clearM.toFixed(2)} m（zoom ${zoom}）`);
  check(serveMax <= 0.3, '停靠该站的每条线路都精确经过同一个站点节点（≤0.3 m）');

  // 2) 只路过不停靠的线路：绕在绕行圆外；原先会穿进圆的确实被改道
  let passMin = Infinity;
  let triggered = 0;
  let bypassErr = 0;
  for (const l of m.lines) {
    for (const s of m.stops) {
      if (l.stopKeySet.has(s.key)) continue;
      const p = toXY(s.lon, s.lat);
      const d = distToSegs(l.renderSegments, p);
      passMin = Math.min(passMin, d);
      if (preDist(l, p) < clearM - 0.05) {
        triggered++;
        bypassErr = Math.max(bypassErr, Math.abs(d - clearM));
      }
    }
  }
  check(
    passMin >= clearM - 0.3,
    `只路过不停靠的线路都绕在节点外（最近 ${passMin.toFixed(2)} m，绕行半径 ${clearM.toFixed(2)} m，差值来自圆弧弦高）`,
  );
  check(
    triggered > 0 && bypassErr <= 0.3,
    `示例中 ${triggered} 处原本会碰节点的过站线路被改道绕行（最大偏差 ${bypassErr.toFixed(2)} m）`,
  );

  // 结果与线路输入顺序无关（每条线的集束/绕行只依赖自身几何和站点集合）
  const mRev = buildModel(raw, center);
  assignColors(
    mRev.lines.map((l) => l.key),
    buildConflictGraph(mRev.lines),
  );
  assignOffsets(mRev.lines, center);
  const reversed = [...mRev.lines].reverse();
  bundleModel({ ...mRev, lines: reversed }, zoom);
  check(
    reversed.every((l) => JSON.stringify(l.renderSegments) === JSON.stringify(m.lines.find((x) => x.key === l.key).renderSegments)),
    '集束结果与线路输入顺序无关',
  );

  // 合成几何：两条共线线路停靠同一站 → 收拢到同一节点，离开集束区后恢复并排间距
  const lat0 = center.lat;
  const lon0 = center.lon;
  const LL = (x, y) => [lon0 + x / mx, lat0 + y / my];
  const mkStop = (key, x, y) => {
    const [lon, lat] = LL(x, y);
    return { key, name: key, lon, lat, dist: 0, inRadius: true, lines: [] };
  };
  const mkLine = (key, pts, { stops = [], offset = [0, 0], serve = [] } = {}) => ({
    key,
    badge: key,
    title: key,
    color: '#000000',
    segments: [pts.map(([x, y]) => LL(x, y))],
    dirs: [{ relId: 1, dir: '', segRange: [0, 1], stopKeys: stops }],
    stopKeySet: new Set(serve),
    stopKeys: [...serve],
    offset,
  });
  const synthetic = (stops, lines) => ({ center: { lat: lat0, lon: lon0 }, radius: 500, stops, lines });
  const yAtX = (seg, x) => {
    const xy = seg.map((q) => toXY(q[0], q[1]));
    for (let i = 1; i < xy.length; i++) {
      const a = xy[i - 1];
      const b = xy[i];
      if ((a[0] - x) * (b[0] - x) <= 0 && Math.abs(b[0] - a[0]) > 1e-9) {
        return a[1] + ((x - a[0]) / (b[0] - a[0])) * (b[1] - a[1]);
      }
    }
    return null;
  };
  {
    const road = [[-100, 0], [100, 0]];
    const sNode = mkStop('s1', 0, 4);
    const A = mkLine('A', road, { stops: ['s1'], offset: [0, 0], serve: ['s1'] });
    const B = mkLine('B', road, { stops: ['s1'], offset: [0, 4.6], serve: ['s1'] });
    bundleModel(synthetic([sNode], [A, B]), zoom);
    const node = toXY(sNode.lon, sNode.lat);
    check(
      distToSegs(A.renderSegments, node) <= 0.15 && distToSegs(B.renderSegments, node) <= 0.15,
      '共线且停靠同一站的两条线收拢经过同一节点（合成直线）',
    );
    const sepFar = Math.abs(yAtX(A.renderSegments[0], 40) - yAtX(B.renderSegments[0], 40));
    const sepNear = Math.abs(yAtX(A.renderSegments[0], 2) - yAtX(B.renderSegments[0], 2));
    check(Math.abs(sepFar - 4.6 * mpp) <= 0.12, `离开节点集束区后恢复并排间距（${sepFar.toFixed(2)} m ≈ 4.6 px）`);
    check(sepNear < sepFar * 0.6, '节点附近线路间距明显小于路段上的并排间距（向节点收拢）');
  }
  {
    // 穿过站节点的“过站不停”线路：绕行到圆外，且统一从行进方向右侧绕过（向东 → 南侧）
    const sNode = mkStop('s1', 0, 0);
    const P = mkLine('P', [[-50, 0], [50, 0]]);
    bundleModel(synthetic([sNode], [P]), zoom);
    const seg = P.renderSegments[0];
    const dmin = distToSegs([seg], [0, 0]);
    check(dmin >= clearM - 0.3 && dmin <= clearM + 0.05, `过站不停线路绕过节点（中心线离节点 ${dmin.toFixed(2)} m ≈ ${clearM.toFixed(2)} m）`);
    const near = seg.map((q) => toXY(q[0], q[1])).filter(([x]) => Math.abs(x) < clearM * 0.2);
    check(near.length > 0 && near.every(([, y]) => y < -clearM * 0.9), '正穿节点时按行进方向右侧绕行（向东行驶走南侧）');
    // 更靠南的过站线路离节点足够远，保持原路径
    const Q = mkLine('Q', [[-50, -30], [50, -30]]);
    bundleModel(synthetic([sNode], [Q]), zoom);
    const same =
      Q.renderSegments[0].length === Q.segments[0].length &&
      Q.renderSegments[0].every((p, i) => Math.abs(p[0] - Q.segments[0][i][0]) < 1e-6 && Math.abs(p[1] - Q.segments[0][i][1]) < 1e-6);
    check(same, '离节点足够远的过站线路保持原路径不变');
  }
}

// 城市级数据里混有全城站台：构建模型时按当前半径裁剪，线路也只记录半径内站点
{
  const synthetic = {
    elements: [
      { type: 'node', id: 9001, lat: center.lat + 0.01, lon: center.lon, tags: { name: '远处站', highway: 'bus_stop' } },
      { type: 'node', id: 9002, lat: center.lat + 0.0005, lon: center.lon, tags: { name: '近处站', highway: 'bus_stop' } },
      {
        type: 'relation',
        id: 9003,
        tags: { type: 'route', route: 'bus', ref: 'T1', name: '测试线' },
        members: [
          { type: 'node', ref: 9001, role: 'stop' },
          { type: 'node', ref: 9002, role: 'stop' },
        ],
      },
    ],
  };
  const near = buildModel(synthetic, center);
  check(near.stops.length === 1 && near.stops[0].key === 'n9002', '城市数据按当前半径裁剪站点');
  check(near.lines.length === 1 && near.lines[0].stopKeys.join() === 'n9002', '线路只保留半径内站点');
  const wide = buildModel(synthetic, { ...center, radius: 2000 });
  check(wide.stops.length === 2, '放大半径后远处站重新出现');
}

// 只画“离开站点的轨迹”：每个方向关系只保留从半径内最先经过的站 → 终点的后半段几何
{
  const lat = center.lat;
  const lonW = 102.701;
  const lonC = 102.713;
  const lonE = 102.725;
  const geom = [lonW, 102.707, lonC, 102.719, lonE].map((lo) => ({ lat, lon: lo }));
  const make = (relations) => ({
    elements: [
      { type: 'node', id: 9101, lat, lon: lonW, tags: { name: 'A端' } },
      { type: 'node', id: 9102, lat: lat + 0.00008, lon: lonC, tags: { name: 'C1站' } },
      { type: 'node', id: 9103, lat, lon: lonE, tags: { name: 'B端' } },
      { type: 'way', id: 9201, nodes: [1, 2, 3, 4, 5] },
      ...relations,
    ],
  });
  const relAB = {
    type: 'relation',
    id: 9301,
    tags: { type: 'route', route: 'bus', ref: 'T1', from: 'A端', to: 'B端' },
    members: [
      { type: 'node', ref: 9101, role: 'platform' },
      { type: 'node', ref: 9102, role: 'platform' },
      { type: 'node', ref: 9103, role: 'platform' },
      { type: 'way', ref: 9201, role: '', geometry: geom },
    ],
  };
  // 1) 半径内只有中间站 C1：A→B 只保留 C1→B 的后半段，A→C1 进站段被截掉
  const m1 = buildModel(make([relAB]), center);
  const pts1 = m1.lines[0].segments.flat();
  const minLon1 = Math.min(...pts1.map((p) => p[0]));
  const maxLon1 = Math.max(...pts1.map((p) => p[0]));
  check(m1.lines.length === 1 && m1.lines[0].stopKeys.join() === 'n9102', '方向关系只保留半径内站点 C1');
  check(Math.abs(minLon1 - lonC) < 2e-4 && Math.abs(maxLon1 - lonE) < 1e-6, '只保留离开 C1 → B 的后半段（截掉 A → C1 进站段）');
  check(
    m1.lines[0].dirs[0].segCount === 1 && m1.lines[0].dirs[0].stopKeys.join() === 'n9102',
    '方向信息记录截断后的段数与站序',
  );

  // 2) 半径放大到包含 A / C1 / B：起点应是行驶方向最靠前的站 A，完整保留
  const mWide = buildModel(make([relAB]), { ...center, radius: 3000 });
  const ptsW = mWide.lines[0].segments.flat();
  check(
    Math.abs(Math.min(...ptsW.map((p) => p[0])) - lonW) < 1e-6 &&
      mWide.lines[0].stopKeys.join() === 'n9101,n9102,n9103',
    '半径包含全部站点时从最靠前的站 A 开始，站序按行驶方向排列',
  );

  // 3) 半径内只有终点（C1 变成终点）：没有离开部分 → 不画该方向轨迹
  const relToC = {
    ...relAB,
    id: 9302,
    tags: { type: 'route', route: 'bus', ref: 'T2', from: 'A端', to: 'C1站' },
    members: [
      { type: 'node', ref: 9101, role: 'platform' },
      { type: 'node', ref: 9102, role: 'platform' },
      { type: 'way', ref: 9201, role: '', geometry: geom.slice(0, 3) },
    ],
  };
  const mEnd = buildModel(make([relToC]), center);
  check(
    mEnd.lines.length === 1 && mEnd.lines[0].stopKeys.join() === 'n9102' && mEnd.lines[0].segments.length === 0,
    '终点在半径内：没有出发轨迹，不画线但仍保留站点归属',
  );
}

// 紧凑存储：只留绘制/列表需要的字段，几何压成微度整数扁平数组
{
  const packed = compactRaw(raw);
  const rawSize = JSON.stringify(raw).length;
  const packedSize = JSON.stringify(packed).length;
  console.log(
    `紧凑存储：${(rawSize / 1024).toFixed(0)} KB → ${(packedSize / 1024).toFixed(0)} KB（省 ${(100 - (packedSize / rawSize) * 100).toFixed(0)}%）`,
  );
  check(packedSize < rawSize * 0.55, '紧凑化后体积不到原数据的 55%');
  const m2 = buildModel(packed, center);
  check(
    m2.stops.length === model.stops.length &&
      m2.stops.every((s, i) => {
        const o = model.stops[i];
        return s.key === o.key && s.name === o.name && s.dist === o.dist && s.lines.length === o.lines.length;
      }),
    '紧凑数据重建出的站点与原始数据完全一致',
  );
  check(
    m2.lines.length === model.lines.length &&
      m2.lines.every((l, i) => {
        const o = model.lines[i];
        return (
          l.key === o.key &&
          l.badge === o.badge &&
          l.title === o.title &&
          l.stopKeys.join() === o.stopKeys.join() &&
          l.relIds.join() === o.relIds.join() &&
          l.dirs.map((d) => d.dir).join('|') === o.dirs.map((d) => d.dir).join('|') &&
          l.segments.length === o.segments.length &&
          JSON.stringify(l.segments) === JSON.stringify(o.segments)
        );
      }),
    '紧凑数据重建出的线路 / 几何 / 站序与原始数据完全一致',
  );
  check(
    m2.stats.routeCount === model.stats.routeCount &&
      m2.stats.segmentCount === model.stats.segmentCount &&
      m2.stats.pointCount === model.stats.pointCount,
    '紧凑数据统计一致',
  );
  check(
    m2.lines.every((l, i) =>
      l.dirs.every((d, j) => {
        const o = model.lines[i].dirs[j];
        return (
          d.allStops.length === o.allStops.length &&
          d.allStops.every((s, k) => {
            const t = o.allStops[k];
            return (
              s.key === t.key &&
              s.inRadius === t.inRadius &&
              Math.abs(s.lat - t.lat) < 2e-5 &&
              Math.abs(s.lon - t.lon) < 2e-5
            );
          })
        );
      }),
    ),
    '紧凑数据保留半径外的沿途站点（成员自带坐标一并保留）',
  );
  check(JSON.stringify(compactRaw(packed)) === JSON.stringify(packed), '紧凑化是幂等的');
  const sum = summarizeRaw(packed);
  check(
    sum.stopCount === raw.elements.filter((e) => e.type === 'node' || e.type === 'way').length &&
      sum.routeCount === model.stats.routeCount &&
      sum.lineCount === model.lines.length,
    '全城摘要（站点 / 线路 / 路径数）正确',
  );
}

// 城市范围与全市查询
check(CITIES.length >= 6 && findCity(center.lat, center.lon)?.id === 'kunming', '城市范围包含昆明示例点');
check(!findCity(1, 1), '范围外的点回退到按点查询');
const cityQuery = buildCityQuery({ bbox: CITIES[0].bbox });
check(
  cityQuery.includes(CITIES[0].bbox.join(',')) && cityQuery.includes('[timeout:240]'),
  '全市查询用城区 bbox 且放宽超时',
);

// 范围半径换算（滑块 ↔ 米数）
check(clampRadius(50) === 100 && clampRadius(99999) === 2000, '半径被夹到 100–2000 m');
check(clampRadius(640.4) === 640, '半径取整');
check(
  sliderToRadius(0) === 100 && sliderToRadius(SLIDER_STEPS) === 2000,
  '滑块两端对应 100 m / 2000 m',
);
check(
  sliderToRadius(radiusToSlider(500)) === 500,
  '滑块位置与米数可往返（500 m）',
);
check(
  sliderToRadius(radiusToSlider(1500)) === 1500,
  '滑块位置与米数可往返（1500 m）',
);
// 指数刻度：小半径一段更精细
const fine = Math.abs(sliderToRadius(radiusToSlider(600)) - 600);
const coarse = Math.abs(sliderToRadius(radiusToSlider(1800)) - 1800);
check(fine <= coarse, '小半径刻度更精细（600 m 比 1800 m 更准）');
check(formatRadius(500) === '500 m' && formatRadius(1000) === '1 km' && formatRadius(1500) === '1.5 km', '半径文本格式化正确');

// 昼夜主题
const at = (h, m = 0) => new Date(2026, 5, 15, h, m, 0);
check(isDayTime(at(12)) === true && isDayTime(at(23, 30)) === false, '中午算白天、深夜算夜间');
check(isDayTime(at(7)) === true && isDayTime(at(6)) === false, '白天时段以 06:30 为界');
check(isDayTime(at(18, 29)) === true && isDayTime(at(18, 30)) === false, '白天时段以 18:30 为界');
check(resolveTheme('day', at(23)) === 'day', '手动白天不受时间影响');
check(resolveTheme('night', at(12)) === 'night', '手动夜间不受时间影响');
check(resolveTheme('auto', at(12)) === 'day' && resolveTheme('auto', at(23)) === 'night', '自动模式按本地时间切换');
check(
  nextMode('auto') === 'day' && nextMode('day') === 'night' && nextMode('night') === 'auto',
  '模式循环：自动 → 白天 → 夜间 → 自动',
);
check(THEME_MODES.length === 3, '共三种模式');
const toNight = msUntilNextSwitch(at(12)) / 3600000;
const toDay = msUntilNextSwitch(at(23)) / 3600000;
check(Math.abs(toNight - (DAY_END_HOUR - 12)) < 0.05, '白天时段算到入夜还有 6.5 小时');
check(Math.abs(toDay - (24 - 23 + DAY_START_HOUR)) < 0.05, '夜间算到天亮还有 7.5 小时');

// 沿途站点：按行驶顺序列出，含半径之外的
const line1 = model.lines.find((l) => l.key === '1') || model.lines[0];
const dir1 = line1.dirs.find((d) => d.allStops?.length);
check(!!dir1, '线路的方向带沿途站点列表');
check(dir1.allStops.length >= dir1.stopKeys.length, '沿途站点不少于半径内站点');
check(
  dir1.allStops.filter((s) => s.inRadius).length === dir1.stopKeys.length,
  '半径内的站点都出现在沿途列表里',
);
check(
  dir1.allStops
    .filter((s) => s.inRadius)
    .map((s) => s.key)
    .join('|') === dir1.stopKeys.join('|'),
  '沿途列表里半径内站点的顺序与行驶顺序一致',
);
check(
  dir1.allStops.every((s) => Number.isFinite(s.lat) && Number.isFinite(s.lon) && Number.isFinite(s.dist)),
  '每个沿途站点都有坐标与距离',
);
check(
  dir1.allStops.some((s) => !s.inRadius),
  '沿途列表包含半径之外的站点（点它可跳过去重搜）',
);
check(model.hasFullStopData === false, '示例数据是旧版抓的：没有半径外站点的元素');

// 主题化线路配色
const relLum = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
};
const sampleColor = model.lines[0]?.color || '#ff6a2b';
const dayColor = adaptColorForTheme(sampleColor, 'day');
const nightColor = adaptColorForTheme(sampleColor, 'night');
check(nightColor === sampleColor, '夜间主题保持原色');
check(/^#[0-9a-f]{6}$/.test(dayColor), '白天主题输出仍是合法 hex');
check(relLum(dayColor) < relLum(sampleColor), '白天主题把线路色压暗，浅底上更清楚');
const hueA = hexToOklch(sampleColor)?.h ?? 0;
const hueB = hexToOklch(dayColor)?.h ?? 0;
const hueDiff = Math.min(Math.abs(hueA - hueB), 360 - Math.abs(hueA - hueB));
check(hueDiff < 2, '白天主题只改明度/彩度，色相不变');
const contrast = (a, b) => {
  const l1 = relLum(a);
  const l2 = relLum(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
};
check(contrast(dayColor, '#e9e7e2') > 2.8, '白天主题下线路与浅色底图的对比度 > 2.8:1');

// 选择层级纯函数 + 从「初始点 + 选择栈」推导地图区域
const fakeLookup = {
  getLine: (k) =>
    ({
      x: { stopKeys: ['m1', 'm2'], dirs: [{ allStops: [{ key: 'm1' }, { key: 'm2' }] }] },
      y: { stopKeys: ['m3'], dirs: [{ allStops: [{ key: 'm3' }] }] },
    })[k] || null,
  getStop: (k) =>
    ({
      m1: { key: 'm1', lines: ['x'] },
      m2: { key: 'm2', lines: ['x'] },
      m3: { key: 'm3', lines: ['y'] },
    })[k] || null,
};
const stopItem = (key, lat, lon) => ({ kind: 'stop', key, lat, lon });
const lineItem = (key) => ({ kind: 'line', key });

let stack = [];
stack = placeSelection(stack, lineItem('x'), fakeLookup);
check(stack.length === 1 && stack[0].key === 'x', '凭空栈选线路 → 第一级');
stack = placeSelection(stack, stopItem('m1', 25.04, 102.72), fakeLookup);
check(stack.length === 2 && stack[1].key === 'm1', '选线路上的站 → 第二级');
let replaced = placeSelection(stack, stopItem('m2', 25.05, 102.73), fakeLookup);
check(replaced.length === 2 && replaced[1].key === 'm2', '同层换另一个站 → 替换第二级而非叠加');
let other = placeSelection(replaced, stopItem('m3', 25.06, 102.74), fakeLookup);
check(other.length === 2 && other[1].key === 'm3' && other[0].key === 'x', '换另一条线的站 → 仍替换第二级，第一级保留');
const deep = placeSelection(other, lineItem('y'), fakeLookup);
check(deep.length === 3 && deep[2].key === 'y', '选服务该站的线路 → 进入第三级');
const deeperStop = placeSelection(deep, stopItem('m1', 25.04, 102.72), fakeLookup);
check(deeperStop.length === 2, '选更深层的站但命中上层候选 → 切回对应层并清更深');
const trunc = deep.slice(0, 2);
check(trunc.length === 2 && trunc[0].key === 'x' && trunc[1].key === 'm3', '切回某层就是截断更深层');

// 初始点 + 选择栈 → 区域推导（无副作用）
const origin = { lat: 25.0365, lon: 102.713, radius: 500 };
const nearStop = stopItem('near', 25.038, 102.713);
const farStop1 = stopItem('far1', 25.055, 102.713);
const farStop2 = stopItem('far2', 25.075, 102.713);
check(deriveAnchors(origin, [lineItem('x')]).length === 1, '只选线路：只有初始点一片区域');
check(deriveAnchors(origin, [lineItem('x'), nearStop]).length === 1, '选中半径内的站点：不另开区域');
let anchors = deriveAnchors(origin, [lineItem('x'), farStop1]);
check(anchors.length === 2 && anchors[1].key === areaKey(farStop1, origin.radius), '选中范围外站点：多出以该站为圆心的一片');
anchors = deriveAnchors(origin, [lineItem('x'), farStop1, lineItem('y'), farStop2]);
check(anchors.length === 3 && anchors[2].stopKey === 'far2', '沿选择链继续跳到更远站点：三片区域都保留');
const replacedStack = [lineItem('x'), stopItem('far3', 25.07, 102.73)];
anchors = deriveAnchors(origin, replacedStack);
check(
  anchors.length === 2 && anchors[1].key === areaKey(replacedStack[1], origin.radius),
  '第二级被替换后：旧站点对应的区域不再出现在推导结果里',
);
check(deriveAnchors(origin, [lineItem('x')]).length === 1, '清掉第二级：回到只剩初始点一片区域');
const snapshot = JSON.stringify(anchors);
deriveAnchors(origin, replacedStack);
check(JSON.stringify(anchors) === snapshot && deriveAnchors(origin, replacedStack).length === 2, '推导是纯函数：重复调用结果稳定');

// 高德回退：坐标系纠偏、线路名匹配、RawData 组装与全程站点合并
{
  const w = { lat: 24.352, lon: 102.543 };
  const g = wgs84ToGcj02(w.lat, w.lon);
  check(haversine(w.lat, w.lon, g.lat, g.lon) > 100, 'GCJ-02 偏移明显（约数百米）');
  const back = gcj02ToWgs84(g.lat, g.lon);
  check(haversine(w.lat, w.lon, back.lat, back.lon) < 1.5, 'GCJ-02 → WGS-84 迭代纠偏误差 < 1.5 m');

  check(
    JSON.stringify(parseAmapLineNames('13路;26路;(停运)高铁临3线；7路红塔区工业园区定时车')) ===
      JSON.stringify(['13路', '26路', '7路红塔区工业园区定时车']),
    'address 拆分线路名并过滤停运线路',
  );
  check(cleanAmapStopName('小庙街(棋阳路)(公交站)') === '小庙街(棋阳路)', '公交站 POI 名称去掉「(公交站)」后缀');
  check(amapPoiId('BV10524203') === 10524203 && amapPoiId('BV10524203') === amapPoiId('BV10524203'), 'POI id 稳定映射为数字节点 id');

  check(matchesAmapLineName('13路(万商汇--北市区花鸟市场)', '13路'), '匹配同编号双向线路');
  check(!matchesAmapLineName('华宁13路(茂地村--华宁客运站)', '13路'), '不把华宁13路混进 13路');
  check(!matchesAmapLineName('25路(第三人民医院新址)(第三人民医院新址(冯井路)--市工人文化宫)', '25路'), '带支线括号的线路不混进基础 25路');
  check(
    matchesAmapLineName('25路(第三人民医院新址)(第三人民医院新址(冯井路)--市工人文化宫)', '25路(第三人民医院新址)'),
    '线路名本身带括号时能匹配对应支线',
  );
  const e13 = parseAmapLineEnds('13路(万商汇--北市区花鸟市场)');
  check(e13.from === '万商汇' && e13.to === '北市区花鸟市场', '线路方向起终点解析正确');
  const e25 = parseAmapLineEnds('25路(第三人民医院新址)(第三人民医院新址(冯井路)--市工人文化宫)');
  check(e25.from === '第三人民医院新址(冯井路)' && e25.to === '市工人文化宫', '嵌套括号的支线起终点解析正确');

  const gcjA = wgs84ToGcj02(24.35, 102.54);
  const gcjB = wgs84ToGcj02(24.358, 102.54);
  const line = parseAmapPolyline(`${gcjA.lon},${gcjA.lat};${gcjB.lon},${gcjB.lat};${gcjB.lon},${gcjB.lat}`);
  check(line.length === 2, 'polyline 解析去重');
  check(haversine(24.35, 102.54, line[0][1], line[0][0]) < 1.5, 'polyline 坐标已纠偏回 WGS-84');

  const stopsRaw = parseAmapBusstops([
    { id: 'BV1', name: '甲站(公交站)', location: `${gcjA.lon},${gcjA.lat}`, sequence: '2' },
    { id: 'BV2', name: '丙站(公交站)', location: `${gcjB.lon},${gcjB.lat}`, sequence: '1' },
    { id: 'BV2', name: '丙站(公交站)', location: `${gcjB.lon},${gcjB.lat}`, sequence: '3' },
  ]);
  check(stopsRaw.length === 2 && stopsRaw[0].name === '丙站' && stopsRaw[1].name === '甲站', 'busstops 按 sequence 排序、清理站名并去重');
  check(stopsRaw.every((s) => Number.isInteger(s.id) && s.id > 0), 'busstops 的 BV id 映射为稳定数字节点 id');
  check(haversine(24.35, 102.54, stopsRaw[1].lat, stopsRaw[1].lon) < 1.5, 'busstops 坐标纠偏到 WGS-84');

  const stopA = { id: 1, name: '甲站', lat: 24.35, lon: 102.54, lines: ['测试1路'] };
  const stopC = { id: 2, name: '乙站', lat: 24.354, lon: 102.54, lines: ['测试1路'] };
  const stopB = { id: 3, name: '丙站', lat: 24.358, lon: 102.54, lines: ['测试1路'] };
  const route = {
    id: 900000000001,
    key: '测试1路',
    name: '测试1路(甲站--丙站)',
    from: '甲站',
    to: '丙站',
    points: [
      [102.54, 24.35],
      [102.54, 24.358],
    ],
    stops: [stopA, stopC, stopB],
  };
  const rawA = compactRaw(buildAmapRaw([stopA, stopC], [route]));
  const mA = buildModel(rawA, { lat: 24.35, lon: 102.54, radius: 500 });
  check(mA.lines.length === 1 && mA.lines[0].badge === '测试1路', '高德 RawData 能构造成线路模型');
  check(mA.lines[0].dirs.length === 1 && mA.lines[0].dirs[0].dir === '甲站 → 丙站', '线路方向与 geometry 来自高德 polyline');
  const allA = mA.lines[0].dirs[0].allStops;
  check(mA.stops.length === 2, '半径内只有甲、乙两站（丙站在范围外不进入站点列表）');
  check(allA.length === 3 && allA.map((s) => s.name).join(',') === '甲站,乙站,丙站', '线路全程站点由 busstops 一次带回并按站序排好');
  check(allA[2].inRadius === false && allA[2].drawn === true, '范围外站点被标为半径外且落在已绘轨迹上');
  check(mA.hasFullStopData === true, '一次查询就带全全程站点（无需二次请求）');
}


// 本地搜索：线路号 / 站名匹配与排序
{
  console.log('本地搜索');
  const fakeLines = [
    { key: '13路', ref: '13路', badge: '13路', title: '13路', names: [] },
    { key: 'K1路', ref: 'K1路', badge: 'K1路', title: 'K1路', names: [] },
    { key: '130路', ref: '130路', badge: '130路', title: '130路', names: [] },
  ];
  const fakeStops = [
    { key: 'n1', name: '得胜桥（青年路）', dist: 120, inRadius: true },
    { key: 'n2', name: '得胜桥（青年路）', dist: 300, inRadius: true },
    { key: 'n3', name: '得胜桥', dist: 260, inRadius: true },
    { key: 'n4', name: '未命名站点', dist: 10, inRadius: true },
  ];
  const hits13 = searchAll(fakeLines, fakeStops, '13');
  check(hits13[0]?.key === '13路', '搜索 13：完全匹配的 13路 排在 130路 前面');
  check(searchAll(fakeLines, fakeStops, '13路')[0]?.key === '13路', '搜索带“路”的线路号也能命中');
  check(searchAll(fakeLines, fakeStops, 'k1')[0]?.key === 'K1路', '搜索忽略大小写');
  const stopHits = searchAll(fakeLines, fakeStops, '得胜桥');
  check(stopHits.filter((h) => h.type === 'stop').length === 2, '同名站只保留一条搜索结果');
  check(stopHits[0]?.key === 'n3', '站名完全匹配排在包含匹配之前');
  check(searchAll(fakeLines, fakeStops, '得胜')[0]?.key === 'n1', '同名站保留距离更近的那个');
  check(searchAll(fakeLines, fakeStops, '   ').length === 0, '空查询不返回结果');
  check(searchAll(fakeLines, fakeStops, '不存在的站线').length === 0, '无匹配返回空数组');
  check(lineMatchScore(fakeLines[0], '一路') === -1 && stopMatchScore(fakeStops[0], '桥') === 2.2, '匹配得分符合预期');
  check(findStopByName(fakeStops, ' 得胜桥 ')?.key === 'n3', '按站名精确查找（忽略空白）');
  check(findStopByName(fakeStops, '得胜') === null, '按站名查找要求完整一致');
  check(findStopsByName(fakeStops, ' 得胜桥（青年路） ').map((s) => s.key).join(',') === 'n1,n2', '同名站取出全部站台（近的在前）');
  check(findStopsByName(fakeStops, '不存在').length === 0, '无同名站返回空数组');
}

// 站数可达与 A→B 换乘（纯函数）
{
  console.log('可达与换乘');
  const mkLine = (key, seqs) => ({
    key,
    dirs: seqs.map((seq) => ({ dir: seq.join('→'), allStops: seq.map((k) => ({ key: k })) })),
  });
  const lines = [
    mkLine('1路', [['A', 'B', 'C'], ['C', 'B', 'A']]),
    mkLine('2路', [['B', 'D', 'E'], ['E', 'D', 'B']]),
    mkLine('3路', [['A', 'F', 'E']]),
    mkLine('4路', [['D', 'G']]),
  ];
  const adj = buildReachGraph(lines);
  check(adj.get('A')?.has('B') && adj.get('B')?.has('C'), '可达图保留线路前进方向的相邻站');
  const r2 = computeReach(lines, 'A', 2);
  check(r2.get('A') === 0 && r2.get('B') === 1 && r2.get('F') === 1, '1 站可达：B、F');
  check(r2.get('C') === 2 && r2.get('D') === 2 && r2.get('E') === 2, '2 站可达：C、D、E（含换乘延伸）');
  check(!r2.has('G'), '3 站才到的 G 不出现在 2 站结果里');
  const r3 = computeReach(lines, 'A', 3, adj);
  check(r3.get('G') === 3, '复用可达图算 3 站可达');
  check(!reachableStops(lines, 'A', 2).some((x) => x.key === 'A'), '可达列表不把起点自己算进去');
  check(computeReach(lines, '不存在', 3).size === 0, '起点不在任一线路里时没有可达站');

  check(forwardGap(['A', 'B', 'C'], 'A', 'C') === 2 && forwardGap(['A', 'B', 'C'], 'C', 'A') === -1, 'forwardGap 只看前进方向');
  check(forwardGap(['A', 'B', 'A', 'C'], 'A', 'C') === 1, 'forwardGap 处理环形重复站（取最近一次经过）');
  check(bestForwardLeg(lines[0], 'A', 'C')?.stops === 2, 'bestForwardLeg 取最短前进乘车段');

  const direct = planTrip(lines, 'A', 'C');
  check(direct.direct.length === 1 && direct.direct[0].lineKey === '1路' && direct.direct[0].stops === 2, 'A→C 直达：1路 2 站');
  const tripAE = planTrip(lines, 'A', 'E');
  check(tripAE.direct.some((d) => d.lineKey === '3路' && d.stops === 2), 'A→E 直达：3路 2 站');
  const tr = tripAE.transfers.find((t) => t.first.lineKey === '1路' && t.second.lineKey === '2路');
  check(!!tr && tr.transferKey === 'B' && tr.totalStops === 3 && tr.first.stops === 1 && tr.second.stops === 2, 'A→E 一次换乘：1路到 B 换 2路，共 3 站');
  const tripEA = planTrip(lines, 'E', 'A');
  check(tripEA.direct.length === 0, 'E→A 没有直达（3路只画了 A→E 方向）');
  check(tripEA.transfers[0]?.first.lineKey === '2路' && tripEA.transfers[0]?.second.lineKey === '1路' && tripEA.transfers[0]?.transferKey === 'B', '换乘查询遵守行驶方向：2路到 B 换 1路');
  check(planTrip(lines, 'A', 'A').direct.length === 0 && planTrip(lines, 'A', 'A').transfers.length === 0, '起终点相同返回空方案');
  check(planTrip(lines, 'A', 'E', { maxTransfers: 0 }).transfers.length === 0, 'maxTransfers=0 不返回换乘方案');

  // 同名站点多个站台：合并所有起终站组合
  const plat = [
    mkLine('1路', [['A1', 'C']]),
    mkLine('2路', [['C', 'B']]),
    mkLine('3路', [['A2', 'B', 'C']]),
  ];
  const many = planTripMany(plat, ['A1', 'A2'], ['B']);
  check(many.direct.some((d) => d.lineKey === '3路' && d.stops === 1), '同名多站台：从另一个站台 A2 直达 B');
  check(many.transfers.some((t) => t.first.lineKey === '1路' && t.second.lineKey === '2路' && t.transferKey === 'C' && t.totalStops === 2), '同名多站台：合并另一站台的换乘方案');
  check(many.fromKey === 'A2' && many.toKey === 'B', '多站台合并时记录最优组合的起终站');
  check(planTripMany(plat, [], ['B']).direct.length === 0 && planTripMany(plat, ['A1'], ['A1']).direct.length === 0, '多站台：空候选 / 同站不返回方案');
}

// 分享视角：URL hash 编解码
{
  console.log('分享视角');
  const view = {
    lat: 25.0365,
    lon: 102.713,
    radius: 500,
    stack: [
      { kind: 'line', key: '13路' },
      { kind: 'stop', key: 'n123', lat: 25.03, lon: 102.71 },
    ],
    theme: 'day',
    basemap: false,
    labels: false,
  };
  const hash = encodeView(view);
  const back = decodeView('#' + hash);
  check(!!back && Math.abs(back.lat - view.lat) < 1e-5 && Math.abs(back.lon - view.lon) < 1e-5 && back.radius === 500, '中心点与半径往返一致');
  check(back?.stack.length === 2 && back.stack[0].kind === 'line' && back.stack[0].key === '13路', '线路选择条目往返一致（含中文）');
  check(back?.stack[1].kind === 'stop' && back.stack[1].key === 'n123' && Math.abs(back.stack[1].lat - 25.03) < 1e-5, '站点选择条目带坐标往返一致');
  check(back?.theme === 'day' && back.basemap === false && back.labels === false, '主题 / 底图 / 线路号显示设置往返一致');
  check(decodeView(hash)?.stack.length === 2, '不带 # 的 hash 也能解析');
  check(decodeView('') === null && decodeView('#v=2&o=1,2,3') === null && decodeView('#v=1&o=abc,2,3') === null, '缺失或非法参数返回 null');
  check(decodeView('#v=1&o=25.0,102.0,99999')?.radius === 2000, '超出范围的半径夹到合法上限');
  check(decodeView('#v=1&o=25.0,102.0,500&s=garbage;l,13%E8%B7%AF')?.stack.length === 1, '跳过未知的选择类型');
  const plain = decodeView(encodeView({ lat: 1, lon: 2, radius: 500, stack: [] }));
  check(!!plain && plain.stack.length === 0 && plain.theme === undefined && plain.basemap === undefined, '未设置的选项解码后保持未指定');
}

console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
