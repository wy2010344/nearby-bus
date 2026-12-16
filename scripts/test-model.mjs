/**
 * 用内置示例快照验证纯逻辑（不依赖浏览器）：
 *   node scripts/test-model.mjs
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { buildModel, buildConflictGraph, compactRaw, summarizeRaw } from '../src/transit.js';
import { buildCityQuery } from '../src/overpass.js';
import { CITIES, findCity } from '../src/cities.js';
import { assignColors, makeCandidates } from '../src/colors.js';
import { assignOffsets, MAX_OFFSET_RADIUS } from '../src/offsets.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const raw = JSON.parse(await readFile(resolve(root, 'data/demo-raw.json'), 'utf8'));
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

console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
