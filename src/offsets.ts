/**
 * 共线线路的“并排偏移”。
 *
 * 为什么需要：同一路段上常有多条公交线完全重叠，即使颜色各不相同，叠在一起也只能看到最上面那条。
 * 做法：给每条线路一个屏幕像素偏移 [dx, dy]（bundling.ts 按当前 zoom 换算成米烘焙进渲染几何，
 *   并在停靠站节点附近收拢到 0），
 *   只对“共享同一段路（way 几何相同）”的线路要求彼此在垂直于道路方向上拉开一定距离。
 * 优化目标：
 *   Σ_pairs  Σ_dir  w · max(0, SPACING − |Δoffset · n_dir|)²  +  λ · (|offset| / SPACING)²
 *   前一项让共路段的线在垂直于该路段方向上错开（权重按共享路段长度归一），
 *   后一项让没有冲突的线尽量留在 [0, 0]（不偏离真实位置）。
 * 候选偏移是一组固定的小网格点；先按冲突度贪心选，再逐线坐标下降直到收敛。
 * 输入顺序无关、结果确定。
 */
import type { LonLat } from './types.ts';

export const OFFSET_SPACING = 4.6; // 相邻线路在屏幕上的期望间距（像素，约等于 z17 时描边宽）
export const MAX_OFFSET_RADIUS = OFFSET_SPACING * 3;
const REG = 0.3; // 偏移量正则化权重（单对完全重叠的罚分 ≈ SPACING² ≈ 21）
const DIR_BINS = 16;

export interface OffsetLine {
  key: string;
  segments: LonLat[][];
  offset?: [number, number];
}

interface AdjEdge {
  j: number;
  w: Float64Array;
  mat?: Float64Array;
}

function buildCandidates(): [number, number, number][] {
  const steps = [0, -OFFSET_SPACING, OFFSET_SPACING, -2 * OFFSET_SPACING, 2 * OFFSET_SPACING, -3 * OFFSET_SPACING, 3 * OFFSET_SPACING];
  const list: [number, number, number][] = [];
  for (const x of steps) {
    for (const y of steps) {
      const r = Math.hypot(x, y);
      if (r > MAX_OFFSET_RADIUS + 1e-6) continue;
      list.push([x, y, r]);
    }
  }
  list.sort((a, b) => a[2] - b[2] || Math.abs(a[0]) - Math.abs(b[0]) || a[0] - b[0] || a[1] - b[1]);
  return list.map(([x, y, r]) => [
    Math.round(x * 100) / 100,
    Math.round(y * 100) / 100,
    Math.round(r * 100) / 100,
  ]);
}

const CANDIDATES = buildCandidates();
const C = CANDIDATES.length;
// 每个方向区间的代表方向 u=(cos,sin) 及其法向量 n=(-sin,cos)
const PERP = Array.from({ length: DIR_BINS }, (_, d) => {
  const ang = ((d + 0.5) / DIR_BINS) * 2 * Math.PI - Math.PI;
  return [-Math.sin(ang), Math.cos(ang)] as [number, number];
});

/** 线段两端点组成的、与方向无关的几何指纹（同一条 way 在不同线路里指纹相同） */
function segKey(seg: LonLat[]): string {
  const a = `${seg[0][0]},${seg[0][1]}`;
  const b = `${seg[seg.length - 1][0]},${seg[seg.length - 1][1]}`;
  return (a < b ? `${a}|${b}` : `${b}|${a}`) + `#${seg.length}`;
}

/**
 * 为每条线路计算屏幕像素偏移，写入 line.offset = [x, y]。
 * @param center 用于经度方向的距离修正
 */
export function assignOffsets<T extends OffsetLine>(
  lines: T[],
  center: { lat: number } = { lat: 0 },
): T[] {
  const cosLat = Math.max(0.2, Math.cos(((center?.lat ?? 0) * Math.PI) / 180));
  const sorted = [...lines].sort((a, b) =>
    a.key.localeCompare(b.key, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }),
  );
  const n = sorted.length;
  for (const line of sorted) line.offset = [0, 0];
  if (n < 2) return lines;

  // 1) 找出所有“共享几何”的线段 → 线路对 → 方向分布（按长度加权）
  const segIndex = new Map<string, number[]>(); // segKey -> 线路下标数组
  const segPts = new Map<string, LonLat[]>();
  for (let i = 0; i < n; i++) {
    const seen = new Set<string>();
    for (const seg of sorted[i].segments) {
      if (!seg || seg.length < 2) continue;
      const k = segKey(seg);
      if (seen.has(k)) continue;
      seen.add(k);
      let arr = segIndex.get(k);
      if (!arr) {
        arr = [];
        segIndex.set(k, arr);
        segPts.set(k, seg);
      }
      arr.push(i);
    }
  }

  /** pairKey -> 方向权重（按边长累计，未归一） */
  const pairBins = new Map<string, Float64Array>();
  for (const [k, owners] of segIndex) {
    if (owners.length < 2) continue;
    const pts = segPts.get(k) as LonLat[];
    const bins = new Float64Array(DIR_BINS);
    let total = 0;
    for (let s = 0; s + 1 < pts.length; s++) {
      // 经度按纬度压缩；屏幕 y 向下，所以南北方向取反
      const ux = (pts[s + 1][0] - pts[s][0]) * cosLat;
      const uy = -(pts[s + 1][1] - pts[s][1]);
      const len = Math.hypot(ux, uy);
      if (len < 1e-9) continue;
      let bin = Math.floor((Math.atan2(uy, ux) / (2 * Math.PI) + 1) * DIR_BINS) % DIR_BINS;
      if (bin < 0) bin += DIR_BINS;
      bins[bin] += len;
      total += len;
    }
    if (total <= 0) continue;
    for (let a = 0; a < owners.length; a++) {
      for (let b = a + 1; b < owners.length; b++) {
        const i = owners[a];
        const j = owners[b];
        const pk = i < j ? `${i}|${j}` : `${j}|${i}`;
        let acc = pairBins.get(pk);
        if (!acc) {
          acc = new Float64Array(DIR_BINS);
          pairBins.set(pk, acc);
        }
        for (let d = 0; d < DIR_BINS; d++) acc[d] += bins[d];
      }
    }
  }

  // 2) 邻接表：每条线的每个共线段邻居 → 归一化的方向权重
  const adj: AdjEdge[][] = sorted.map(() => []);
  for (const [pk, bins] of pairBins) {
    const [i, j] = pk.split('|').map(Number);
    let sum = 0;
    for (let d = 0; d < DIR_BINS; d++) sum += bins[d];
    if (sum <= 0) continue;
    const w = new Float64Array(DIR_BINS);
    for (let d = 0; d < DIR_BINS; d++) w[d] = bins[d] / sum;
    adj[i].push({ j, w });
    adj[j].push({ j: i, w });
  }

  // 每条邻接边预计算 C×C 罚分矩阵：mat[a*C + b] = 线取候选 a、邻线取候选 b 时的横向间距罚分
  for (const list of adj) {
    for (const e of list) {
      const mat = new Float64Array(C * C);
      for (let a = 0; a < C; a++) {
        for (let b = 0; b < C; b++) {
          const dx = CANDIDATES[a][0] - CANDIDATES[b][0];
          const dy = CANDIDATES[a][1] - CANDIDATES[b][1];
          let p = 0;
          for (let d = 0; d < DIR_BINS; d++) {
            const w = e.w[d];
            if (w <= 0) continue;
            const sep = Math.abs(dx * PERP[d][0] + dy * PERP[d][1]);
            const gap = OFFSET_SPACING - sep;
            if (gap > 0) p += w * gap * gap;
          }
          mat[a * C + b] = p;
        }
      }
      e.mat = mat;
    }
  }
  const reg = CANDIDATES.map((c) => REG * (c[2] / OFFSET_SPACING) ** 2);

  // 3) 初始分配：按冲突度从高到低，每条线在当前邻居偏移下选自身罚分最小的候选
  const offsets: number[] = new Array<number>(n).fill(0); // 候选下标，0 即 [0, 0]
  const degree = adj.map((a) => a.length);
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => degree[b] - degree[a] || a - b);
  const costOf = (i: number, cand: number) => {
    let c = reg[cand];
    for (const e of adj[i]) c += (e.mat as Float64Array)[cand * C + offsets[e.j]];
    return c;
  };
  for (const i of order) {
    let best = 0;
    let bestC = costOf(i, 0);
    for (let c = 1; c < C; c++) {
      const v = costOf(i, c);
      if (v < bestC - 1e-9) {
        bestC = v;
        best = c;
      }
    }
    offsets[i] = best;
  }

  // 4) 坐标下降：逐线重选最优候选，直到没有改进
  for (let sweep = 0; sweep < 60; sweep++) {
    let changed = false;
    for (const i of order) {
      let best = offsets[i];
      let bestC = costOf(i, best);
      for (let c = 0; c < C; c++) {
        if (c === best) continue;
        const v = costOf(i, c);
        if (v < bestC - 1e-9) {
          bestC = v;
          best = c;
        }
      }
      if (best !== offsets[i]) {
        offsets[i] = best;
        changed = true;
      }
    }
    if (!changed) break;
  }

  for (let i = 0; i < n; i++) {
    const c = CANDIDATES[offsets[i]];
    sorted[i].offset = [c[0], c[1]];
  }
  return lines;
}

/** 调试/测试用：暴露候选偏移与总罚分计算 */
export function offsetsDebug(): {
  candidates: [number, number, number][];
  spacing: number;
  reg: number;
} {
  return { candidates: CANDIDATES, spacing: OFFSET_SPACING, reg: REG };
}
