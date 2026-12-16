/**
 * 集束（bundling）：停靠同一站点的线路收拢到该站的一个节点上；只路过不停靠的线路绕开这个节点。
 *
 * 背景：原先是整条线一个恒定像素偏移（mapview 的 line-translate），线不会真的经过站点圆点，
 * 站台又常离路径几米到十几米，于是「线路停不停这个站」在地图上看不出来。
 *
 * 规则（都在经纬度几何里烘焙，px 尺寸按当前 zoom 换算成米，缩放结束后重算）：
 *  1. 停靠收拢：对每条线路的每个方向，把该方向停靠的半径内站点按行驶顺序投影到路径上。
 *     在站点前后 [s−L, s+R] 的「集束区」内，把「原始路径 + 并排偏移」向站点节点收拢：
 *         R(s) = S + (P(s) + offset − S) · smoothstep(|s − S_arc| / L 或 R)
 *     节点处所有停靠线路精确经过同一个站点坐标，离开集束区后恢复各自的并排偏移。
 *     L/R 取集束区半长 reach、相邻站点间距的一半、路径余量三者最小，相邻站点的集束区不重叠。
 *  2. 过站绕行：对不停靠该站的线路，如果其（含并排偏移的）路径进入以站点为圆心、半径 clear 的圆，
 *     把圆内的一段换成圆周圆弧绕过去：优先走原路径偏心的那一侧；近乎正穿圆心时，
 *     统一从行进方向的右侧绕过（屏幕坐标 y 向下，右侧 = (dy, −dx)），保证结果确定。
 *
 * 输入是 transit.ts 的模型（line.segments / line.dirs[].segRange / line.offset / model.stops），
 * 输出写到 line.renderSegments（一条方向一段折线），不改动原始 segments。
 */
import type { Line, LonLat, Model, Stop } from './types.ts';

export const BUNDLE_DEFAULTS = {
  reachPx: 16, // 集束区沿路径半长（屏幕像素）
  clearPx: 10, // 绕行圆半径：线路中心线离节点至少这么远（屏幕像素）
  maxSnapM: 35, // 站点离路径超过这个米数就不硬拉进节点（OSM 数据质量问题兜底）
  arcStepRad: 0.35, // 绕行圆弧采样角步长（弧度）
};

const M_PER_DEG = 111195; // 地球半径 6371008.8 m 时每度约 111195 m
const WORLD_M = 40075016.686;
const round7 = (v: number) => Math.round(v * 1e7) / 1e7;

export type XY = [number, number];

interface Projection {
  toXY(lon: number, lat: number): XY;
  toLL(x: number, y: number): XY;
}

interface PathPt {
  x: number;
  y: number;
  stop?: Stop;
}

interface BundleNode {
  s: number;
  d: number;
  stop: Stop;
  stopXY: XY;
}

interface BundleContext {
  proj: Projection;
  mpp: number;
  stops: Map<string, Stop>;
  stopList: Stop[];
  reach: number;
  clear: number;
  maxSnapM: number;
  arcStepRad: number;
  offsetsEnabled: boolean;
}

/** 当前纬度的地面分辨率（米/像素，MapLibre 512px 瓦片口径） */
export function metersPerPixel(lat: number, zoom: number): number {
  return (WORLD_M * Math.cos((lat * Math.PI) / 180)) / (512 * 2 ** zoom);
}

/** 以 (lon0, lat0) 为原点的局部等距平面（米，x 向东、y 向北） */
function makeProjection(lon0: number, lat0: number): Projection {
  const mx = M_PER_DEG * Math.cos((lat0 * Math.PI) / 180);
  const my = M_PER_DEG;
  return {
    toXY: (lon: number, lat: number) => [(lon - lon0) * mx, (lat - lat0) * my],
    toLL: (x: number, y: number) => [lon0 + x / mx, lat0 + y / my],
  };
}

const smoothstep = (x: number) => {
  const t = x <= 0 ? 0 : x >= 1 ? 1 : x;
  return t * t * (3 - 2 * t);
};

function cumulative(pts: XY[]): Float64Array {
  const cum = new Float64Array(pts.length);
  for (let i = 1; i < pts.length; i++) {
    cum[i] = cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  return cum;
}

/** 弧长 s 处的路径点（线性插值） */
function pointAt(pts: XY[], cum: Float64Array, s: number): XY {
  const n = pts.length;
  if (s <= 0) return [pts[0][0], pts[0][1]];
  const total = cum[n - 1];
  if (s >= total) return [pts[n - 1][0], pts[n - 1][1]];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= s) lo = mid;
    else hi = mid;
  }
  const a = pts[lo];
  const b = pts[lo + 1];
  const len = cum[lo + 1] - cum[lo];
  const t = len > 0 ? (s - cum[lo]) / len : 0;
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

/**
 * 把点 p 投影到路径上，返回 { s: 弧长位置, d: 横向距离 }。
 * 只从弧长 minS 起往后找，保证同一方向的站点投影位置按行驶顺序单调不减。
 */
function projectOnPath(p: XY, pts: XY[], cum: Float64Array, minS: number): { s: number; d: number } {
  const n = pts.length;
  const total = cum[n - 1];
  const from = Math.max(0, Math.min(minS, total));
  let best: { s: number; d: number } | null = null;
  for (let i = 0; i < n - 1; i++) {
    const s0 = cum[i];
    const s1 = cum[i + 1];
    if (s1 <= from + 1e-9) continue;
    const a = pts[i];
    const b = pts[i + 1];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const l2 = dx * dx + dy * dy;
    const len = Math.sqrt(l2);
    let t = l2 > 0 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2 : 0;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const minT = len > 0 ? Math.max(0, (from - s0) / len) : 0;
    if (t < minT) t = minT;
    const qx = a[0] + t * dx;
    const qy = a[1] + t * dy;
    const d = Math.hypot(p[0] - qx, p[1] - qy);
    if (!best || d < best.d - 1e-9) best = { s: s0 + t * len, d };
  }
  if (best) return best;
  const e = pts[n - 1];
  return { s: from, d: Math.hypot(p[0] - e[0], p[1] - e[1]) };
}

/** 把方向的若干段原始折线（段首尾相接）拼成一条，去掉连续重复点；返回局部平面坐标 */
function concatDirectionPath(
  line: Line,
  range: [number, number],
  proj: Projection,
): XY[] {
  const pts: LonLat[] = [];
  for (let i = range[0]; i < range[1]; i++) {
    const seg = line.segments[i];
    if (!seg) continue;
    for (const p of seg) {
      const last = pts[pts.length - 1];
      if (last && last[0] === p[0] && last[1] === p[1]) continue;
      pts.push(p);
    }
  }
  return pts.map((p) => proj.toXY(p[0], p[1]));
}

/**
 * 生成一个方向的集束后折线（局部平面坐标，带 stop 引用以便节点处回写精确经纬度）：
 *   - 集束区外：原始路径 + 并排偏移
 *   - 集束区内：向停靠站节点收拢（节点处恒等于站点坐标）
 */
function buildDirectionPath(
  pts: XY[],
  cum: Float64Array,
  nodes: BundleNode[],
  ox: number,
  oy: number,
  reach: number,
): PathPt[] {
  const total = cum[pts.length - 1];
  const k = nodes.length;
  const zones = nodes.map((nd, i) => {
    const leftLimit = i > 0 ? (nd.s - nodes[i - 1].s) / 2 : nd.s;
    const rightLimit = i < k - 1 ? (nodes[i + 1].s - nd.s) / 2 : total - nd.s;
    return {
      L: Math.min(reach, Math.max(0, leftLimit)),
      R: Math.min(reach, Math.max(0, rightLimit)),
    };
  });

  // 采样位置：全部原始顶点（集束区内可能还有拐弯）+ 各站的节点、集束区边界与平滑采样点
  const samples: Array<{ s: number; node?: number }> = [];
  for (let j = 0; j < pts.length; j++) samples.push({ s: cum[j] });
  const FRACS = [0.18, 0.36, 0.56, 0.76];
  for (let i = 0; i < k; i++) {
    const nd = nodes[i];
    const z = zones[i];
    samples.push({ s: nd.s, node: i });
    if (z.L > 1e-6) {
      samples.push({ s: nd.s - z.L });
      for (const f of FRACS) samples.push({ s: nd.s - z.L * f });
    }
    if (z.R > 1e-6) {
      samples.push({ s: nd.s + z.R });
      for (const f of FRACS) samples.push({ s: nd.s + z.R * f });
    }
  }
  samples.sort((a, b) => a.s - b.s);

  const out: PathPt[] = [];
  const push = (x: number, y: number, stop?: Stop) => {
    const last = out[out.length - 1];
    if (last && Math.hypot(last.x - x, last.y - y) < 1e-4) {
      if (stop && !last.stop) last.stop = stop;
      return;
    }
    out.push(stop ? { x, y, stop } : { x, y });
  };

  for (const smp of samples) {
    const s = Math.max(0, Math.min(total, smp.s));
    if (smp.node != null) {
      const nd = nodes[smp.node];
      push(nd.stopXY[0], nd.stopXY[1], nd.stop);
      continue;
    }
    const p = pointAt(pts, cum, s);
    let zone = -1;
    for (let i = 0; i < k; i++) {
      const z = zones[i];
      if (s >= nodes[i].s - z.L - 1e-9 && s <= nodes[i].s + z.R + 1e-9) {
        zone = i;
        break;
      }
    }
    if (zone < 0) {
      push(p[0] + ox, p[1] + oy);
      continue;
    }
    const nd = nodes[zone];
    const z = zones[zone];
    const half = s < nd.s ? z.L : z.R;
    const a = half > 1e-9 ? smoothstep(Math.abs(s - nd.s) / half) : 1;
    push(nd.stopXY[0] + (p[0] + ox - nd.stopXY[0]) * a, nd.stopXY[1] + (p[1] + oy - nd.stopXY[1]) * a);
  }
  return out;
}

interface CircleRun {
  startSeg: number;
  startT: number;
  endSeg: number;
  endT: number;
}

/**
 * 绕行：把折线 src 在圆（cx, cy, R）内的一段换成圆周圆弧。
 * 点对象保留附加字段（如 stop 引用）。结果确定：原路径偏心时走同一侧，近穿圆心时走行进方向右侧。
 */
function bypassCircle(
  src: PathPt[],
  cx: number,
  cy: number,
  R: number,
  stepRad: number,
): PathPt[] {
  const n = src.length;
  if (n < 2) return src;
  const runs: CircleRun[] = [];
  let open: CircleRun | null = null;
  for (let i = 0; i < n - 1; i++) {
    const a = src[i];
    const b = src[i + 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const fx = a.x - cx;
    const fy = a.y - cy;
    const A = dx * dx + dy * dy;
    const B = 2 * (fx * dx + fy * dy);
    const C = fx * fx + fy * fy - R * R;
    let t0 = NaN;
    let t1 = NaN;
    if (A < 1e-14) {
      if (C < 0) {
        t0 = 0;
        t1 = 1;
      }
    } else {
      const disc = B * B - 4 * A * C;
      if (disc > 0) {
        const sq = Math.sqrt(disc);
        let lo = (-B - sq) / (2 * A);
        let hi = (-B + sq) / (2 * A);
        if (lo < 0) lo = 0;
        if (hi > 1) hi = 1;
        if (hi - lo > 1e-9) {
          t0 = lo;
          t1 = hi;
        }
      }
    }
    if (Number.isNaN(t0)) {
      // 本段不在圆内：上一段如果正好在顶点 i（t=1）处贴近/在圆内，则在此收尾
      if (open) {
        open.endSeg = i - 1;
        open.endT = 1;
        runs.push(open);
        open = null;
      }
      continue;
    }
    if (open) {
      open.endSeg = i;
      open.endT = t1;
    } else {
      open = { startSeg: i, startT: t0, endSeg: i, endT: t1 };
    }
    if (t1 < 1 - 1e-9) {
      runs.push(open);
      open = null;
    }
  }
  if (open) {
    open.endSeg = n - 2;
    open.endT = 1;
    runs.push(open);
  }
  if (!runs.length) return src;

  const out: PathPt[] = [];
  const push = (pt: PathPt) => {
    const last = out[out.length - 1];
    if (last && Math.hypot(last.x - pt.x, last.y - pt.y) < 1e-5) return;
    out.push(pt);
  };
  const ptAt = (seg: number, t: number): PathPt => {
    const a = src[seg];
    const b = src[seg + 1];
    if (t <= 1e-12) return { ...a };
    if (t >= 1 - 1e-12) return { ...b };
    return { ...a, x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
  };
  const toCircle = (pt: PathPt, fx: number): PathPt => {
    const d = Math.hypot(pt.x - cx, pt.y - cy);
    if (d >= R - 1e-9) return pt;
    const ux = d > 1e-9 ? (pt.x - cx) / d : fx;
    const uy = d > 1e-9 ? (pt.y - cy) / d : 0;
    return { ...pt, x: cx + ux * R, y: cy + uy * R };
  };

  let idx = 0;
  for (const run of runs) {
    const g0 = run.startSeg + run.startT;
    const g1 = run.endSeg + run.endT;
    while (idx < n && idx < g0 - 1e-9) {
      push({ ...src[idx] });
      idx++;
    }
    const A = toCircle(ptAt(run.startSeg, run.startT), 1);
    const B = toCircle(ptAt(run.endSeg, run.endT), 0);
    push(A);

    const angA = Math.atan2(A.y - cy, A.x - cx);
    const angB = Math.atan2(B.y - cy, B.x - cx);
    let ccw = angB - angA;
    while (ccw <= 0) ccw += 2 * Math.PI; // (0, 2π]

    // 原路径在圆内的中点：偏在哪一侧就走哪一侧的圆弧；正穿圆心则走行进方向右侧
    const mid = (g0 + g1) / 2;
    const ms = Math.min(run.endSeg, Math.floor(mid + 1e-9));
    const mp = ptAt(ms, Math.max(0, Math.min(1, mid - ms)));
    const vx = mp.x - cx;
    const vy = mp.y - cy;
    const vm = Math.hypot(vx, vy);
    const midCcw = angA + ccw / 2;
    let sideX: number;
    let sideY: number;
    if (vm > 0.12 * R) {
      sideX = vx;
      sideY = vy;
    } else {
      sideX = B.y - A.y; // 屏幕 y 向下时行进方向 (dx,dy) 的右侧向量是 (dy, −dx)
      sideY = -(B.x - A.x);
    }
    const delta =
      Math.cos(midCcw) * sideX + Math.sin(midCcw) * sideY >= 0 ? ccw : ccw - 2 * Math.PI;

    const steps = Math.max(2, Math.ceil(Math.abs(delta) / stepRad));
    for (let k = 1; k < steps; k++) {
      const ang = angA + (delta * k) / steps;
      push({ x: cx + Math.cos(ang) * R, y: cy + Math.sin(ang) * R });
    }
    push(B);
    while (idx < n && idx <= g1 + 1e-9) idx++;
  }
  while (idx < n) {
    push({ ...src[idx] });
    idx++;
  }
  return out;
}

/** 生成一条线路的渲染几何：逐方向做“停靠收拢”，再对不停靠的站点做“过站绕行” */
function buildLineGeometry(line: Line, ctx: BundleContext): LonLat[][] {
  const { proj, stops, offsetsEnabled } = ctx;
  const px = offsetsEnabled && Array.isArray(line.offset) ? line.offset : [0, 0];
  const ox = (Number(px[0]) || 0) * ctx.mpp;
  const oy = -(Number(px[1]) || 0) * ctx.mpp; // 像素 y 向下 → 局部平面 y 向北
  const out: LonLat[][] = [];

  for (const dir of line.dirs || []) {
    if (!dir.segRange || dir.segRange[1] <= dir.segRange[0]) continue;
    const raw = concatDirectionPath(line, dir.segRange, proj);
    if (raw.length < 2) continue;
    const cum = cumulative(raw);
    const total = cum[raw.length - 1];
    if (!(total > 1e-6)) continue;

    // 该方向停靠的半径内站点 → 按行驶顺序投影到路径
    const nodes: BundleNode[] = [];
    let minS = 0;
    for (const sk of dir.stopKeys || []) {
      const st = stops.get(sk);
      if (!st) continue;
      const stopXY = proj.toXY(st.lon, st.lat);
      const hit = projectOnPath(stopXY, raw, cum, minS);
      if (hit.d > ctx.maxSnapM) continue;
      nodes.push({ s: hit.s, d: hit.d, stop: st, stopXY });
      minS = hit.s;
    }

    let path: PathPt[] = nodes.length
      ? buildDirectionPath(raw, cum, nodes, ox, oy, ctx.reach)
      : raw.map((p) => ({ x: p[0] + ox, y: p[1] + oy }));
    if (path.length < 2) continue;

    // 只路过、不停靠（这个方向不收拢到它）的站点：路径进入绕行圆就改成圆弧绕过去
    // 先用路径包围盒（每次改道后向外放宽 clear）滤掉离整条线都远的站点，省掉无谓的逐段求交
    const servedHere = new Set(nodes.map((nd) => nd.stop.key));
    let bx0 = Infinity;
    let bx1 = -Infinity;
    let by0 = Infinity;
    let by1 = -Infinity;
    for (const pt of path) {
      if (pt.x < bx0) bx0 = pt.x;
      if (pt.x > bx1) bx1 = pt.x;
      if (pt.y < by0) by0 = pt.y;
      if (pt.y > by1) by1 = pt.y;
    }
    for (const st of ctx.stopList) {
      if (servedHere.has(st.key)) continue;
      const c = proj.toXY(st.lon, st.lat);
      if (c[0] < bx0 - ctx.clear || c[0] > bx1 + ctx.clear || c[1] < by0 - ctx.clear || c[1] > by1 + ctx.clear) continue;
      const next = bypassCircle(path, c[0], c[1], ctx.clear, ctx.arcStepRad);
      if (next !== path) {
        path = next;
        bx0 -= ctx.clear;
        bx1 += ctx.clear;
        by0 -= ctx.clear;
        by1 += ctx.clear;
      }
    }

    // 转回经纬度：节点处回写站点原始坐标，其余按 1e-7 度取整
    const seg: LonLat[] = path.map((pt) => {
      if (pt.stop) return [pt.stop.lon, pt.stop.lat];
      const ll = proj.toLL(pt.x, pt.y);
      return [round7(ll[0]), round7(ll[1])];
    });
    out.push(seg);
  }
  return out;
}

export type BundleOptions = Partial<typeof BUNDLE_DEFAULTS> & { offsets?: boolean };

/**
 * 给模型里每条线路写入 renderSegments（按当前 zoom 的像素尺寸换算成米烘焙）。
 * 纯计算、结果只取决于 model 内容和 zoom；不改动 line.segments。
 * @param model transit.ts 的 buildModel 结果（line.offset 由 assignOffsets 填好）
 * @param zoom 当前（或烘焙用）地图缩放级别
 */
export function bundleModel<T extends Model>(model: T, zoom: number, opts: BundleOptions = {}): T {
  if (!model || !Array.isArray(model.lines)) return model;
  const cfg = { ...BUNDLE_DEFAULTS, ...opts };
  const lat0 = model.center?.lat ?? model.stops?.[0]?.lat ?? 0;
  const lon0 = model.center?.lon ?? model.stops?.[0]?.lon ?? 0;
  const mpp = metersPerPixel(lat0, Number.isFinite(zoom) ? zoom : 16);
  const ctx: BundleContext = {
    proj: makeProjection(lon0, lat0),
    mpp,
    stops: new Map((model.stops || []).map((s) => [s.key, s])),
    stopList: model.stops || [],
    reach: cfg.reachPx * mpp,
    clear: cfg.clearPx * mpp,
    maxSnapM: cfg.maxSnapM,
    arcStepRad: cfg.arcStepRad,
    offsetsEnabled: opts.offsets !== false,
  };
  for (const line of model.lines) {
    line.renderSegments = buildLineGeometry(line, ctx);
  }
  return model;
}
