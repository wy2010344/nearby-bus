/**
 * 线路配色。
 *
 * 思路：
 *   1. 在 OKLCH（感知均匀）色彩空间里撒一个候选色网格（色相 0–360°，明度 0.55–0.71，彩度 0.085–0.17，
 *      只保留 sRGB 色域内的颜色），再用“最远点采样”：每次挑一个离已选颜色最远的色，
 *      得到一组两两尽量拉开的、不重复的调色板。线路越多，调色板自动往后延伸。
 *   2. 不是随机抽色，而是对“冲突图”（共路段 / 共站点的线路）做着色：
 *      先按冲突度贪心分配，再用两两交换的局部搜索降低总罚分（OKLab 距离越近罚得越重）。
 *   3. 输入顺序无关、结果确定：同一片区域的配色每次打开都稳定，不会刷新一次变一次。
 */

interface Oklab {
  L: number;
  a: number;
  b: number;
}

interface Oklch {
  L: number;
  C: number;
  h: number;
}

interface PoolColor extends Oklab {
  hex: string;
  hue: number;
}

const L_LEVELS = [0.55, 0.6, 0.66, 0.71];
const C_LEVELS = [0.085, 0.13, 0.17];
const HUE_STEP = 5;

function srgbFromLinear(c: number): number {
  return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** OKLCH → OKLab */
function oklchToOklab(L: number, C: number, hueDeg: number): Oklab {
  const h = (hueDeg * Math.PI) / 180;
  return { L, a: C * Math.cos(h), b: C * Math.sin(h) };
}

function oklabToLinear({ L, a, b }: Oklab): { r: number; g: number; b: number } {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ ** 3;
  const m = m_ ** 3;
  const s = s_ ** 3;
  return {
    r: +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    g: -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    b: -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  };
}

/** OKLab → #rrggbb；超出 sRGB 色域返回 null */
function oklabToHex(lab: Oklab): string | null {
  const { r, g, b } = oklabToLinear(lab);
  const eps = 0.002;
  if (r < -eps || g < -eps || b < -eps || r > 1 + eps || g > 1 + eps || b > 1 + eps) return null;
  const hex = (c: number) => {
    const v = Math.round(Math.min(1, Math.max(0, srgbFromLinear(c))) * 255);
    return v.toString(16).padStart(2, '0');
  };
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

export function oklchToHex(L: number, C: number, hueDeg: number): string | null {
  return oklabToHex(oklchToOklab(L, C, hueDeg));
}

/** OKLab 欧氏距离 ×100（近似人眼可感知的 ΔE） */
function labDistance(p: Oklab, q: Oklab): number {
  return Math.hypot(p.L - q.L, p.a - q.a, p.b - q.b) * 100;
}

let poolCache: PoolColor[] | null = null;

/** 候选色网格（去重、去色域外），按固定顺序排列，保证结果确定 */
function buildPool(): PoolColor[] {
  if (poolCache) return poolCache;
  const pool: PoolColor[] = [];
  const seen = new Set<string>();
  for (let hue = 0; hue < 360; hue += HUE_STEP) {
    for (const L of L_LEVELS) {
      for (const C of C_LEVELS) {
        const lab = oklchToOklab(L, C, hue);
        const hex = oklabToHex(lab);
        if (!hex || seen.has(hex)) continue;
        seen.add(hex);
        pool.push({ hex, hue, L: lab.L, a: lab.a, b: lab.b });
      }
    }
  }
  poolCache = pool;
  return pool;
}

/**
 * 生成 n 个两两尽量远的候选色（最远点采样，确定性）。
 * 第一个色固定取“鲜亮橙红”（色相 25° 附近、L≈0.64、C≈0.17），保证调色板起点观感好。
 */
export function makeCandidates(n: number): PoolColor[] {
  const pool = buildPool();
  const used = new Array<boolean>(pool.length).fill(false);
  const chosen: PoolColor[] = [];
  if (n <= 0) return chosen;

  let start = 0;
  let startScore = Infinity;
  for (let i = 0; i < pool.length; i++) {
    const p = pool[i];
    const chroma = Math.hypot(p.a, p.b);
    const score = Math.abs(p.hue - 25) * 3 + Math.abs(p.L - 0.64) * 100 + Math.abs(chroma - 0.17) * 100;
    if (score < startScore - 1e-9) {
      startScore = score;
      start = i;
    }
  }
  used[start] = true;
  chosen.push(pool[start]);
  const minDist = pool.map((p) => labDistance(p, pool[start]));

  while (chosen.length < n && chosen.length < pool.length) {
    let bestI = -1;
    let bestD = -1;
    for (let i = 0; i < pool.length; i++) {
      if (used[i]) continue;
      if (minDist[i] > bestD + 1e-9) {
        bestD = minDist[i];
        bestI = i;
      }
    }
    if (bestI < 0) break;
    used[bestI] = true;
    chosen.push(pool[bestI]);
    for (let i = 0; i < pool.length; i++) {
      if (used[i]) continue;
      const d = labDistance(pool[i], pool[bestI]);
      if (d < minDist[i]) minDist[i] = d;
    }
  }
  return chosen;
}

/**
 * @param keys 线路 key
 * @param conflicts 冲突图
 * @returns key → #rrggbb
 */
export function assignColors(
  keys: Iterable<string>,
  conflicts?: Map<string, Set<string>>,
): Map<string, string> {
  const list = [...keys];
  const n = list.length;
  const result = new Map<string, string>();
  if (n === 0) return result;

  const candidates = makeCandidates(n);
  const degree = (k: string) => conflicts?.get(k)?.size ?? 0;
  // 输入顺序无关：先按冲突度、再按 key 排序
  const order = list.sort(
    (a, b) => degree(b) - degree(a) || a.localeCompare(b, 'zh-Hans-CN', { numeric: true }),
  );
  const indexOf = new Map(order.map((k, i) => [k, i]));
  const adj: number[][] = order.map((k) =>
    [...(conflicts?.get(k) ?? [])].map((nk) => indexOf.get(nk)).filter((v): v is number => v !== undefined),
  );

  // 目标距离：相邻线路希望至少差这么多（ΔE 口径）；线路多时很难全部达到，用罚分逼近
  const target = 24;
  const penalty = (ci: Oklab, cj: Oklab) => {
    const gap = target - labDistance(ci, cj);
    return gap > 0 ? gap * gap * gap : 0;
  };

  // 1) 贪心：按冲突度从高到低，每条线挑罚分最小的未用候选色
  const assigned: Array<PoolColor | null> = new Array(n).fill(null);
  const used = new Array<boolean>(n).fill(false);
  for (let idx = 0; idx < n; idx++) {
    let bestIndex = 0;
    let bestScore = Infinity;
    for (let i = 0; i < n; i++) {
      if (used[i]) continue;
      let score = 0;
      for (const t of adj[idx]) {
        const at = assigned[t];
        if (at) score += penalty(candidates[i], at);
      }
      if (score < bestScore - 1e-9) {
        bestScore = score;
        bestIndex = i;
      }
    }
    used[bestIndex] = true;
    assigned[idx] = candidates[bestIndex];
  }

  // 2) 局部搜索：两两交换颜色，只要能降低总罚分就换，直到无法改进。
  //    线路极多时（城市级数据 1 km 半径可能上百条）限制轮数，避免 O(n²·邻接·轮数) 过于耗时。
  const maxIter = n <= 60 ? 400 : Math.max(10, Math.min(60, Math.floor(3600 / n)));
  for (let iter = 0; iter < maxIter; iter++) {
    let best: { i: number; j: number; gain: number } | null = null;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const ci = assigned[i] as PoolColor;
        const cj = assigned[j] as PoolColor;
        let before = 0;
        let after = 0;
        for (const t of adj[i]) {
          if (t === j) continue;
          const at = assigned[t] as PoolColor;
          before += penalty(ci, at);
          after += penalty(cj, at);
        }
        for (const t of adj[j]) {
          if (t === i) continue;
          const at = assigned[t] as PoolColor;
          before += penalty(cj, at);
          after += penalty(ci, at);
        }
        const gain = before - after;
        if (gain > 1e-9 && (!best || gain > best.gain + 1e-12)) best = { i, j, gain };
      }
    }
    if (!best) break;
    [assigned[best.i], assigned[best.j]] = [assigned[best.j], assigned[best.i]];
  }

  for (let i = 0; i < n; i++) result.set(order[i], (assigned[i] as PoolColor).hex);
  return result;
}

/* ---------------- 主题化：同一套色相在不同底色下的明度微调 ---------------- */

/** #rrggbb → OKLCH（解析失败返回 null） */
export function hexToOklch(hex: string): Oklch | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex ?? '').trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  const r = srgbToLinear(((n >> 16) & 255) / 255);
  const g = srgbToLinear(((n >> 8) & 255) / 255);
  const b = srgbToLinear((n & 255) / 255);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const mm = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * mm - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * mm + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * mm - 0.808675766 * s;
  const C = Math.hypot(A, B);
  let h = (Math.atan2(B, A) * 180) / Math.PI;
  if (h < 0) h += 360;
  return { L, C, h };
}

/**
 * 同一套线路配色在浅色 / 深色底图上的微调。
 *
 * 夜间底图偏暗，配色保持原样（OKLCH L 0.55–0.71 对比度足够）；
 * 白天底图偏亮，同样的明度会显得发灰，于是把明度压低、彩度略提，
 * 在浅色底上对比度约提升到 3:1，同时色相不变，线路之间仍然两两可分。
 */
export function adaptColorForTheme(hex: string, theme: string): string {
  if (theme !== 'day') return hex;
  const c = hexToOklch(hex);
  if (!c) return hex;
  const L = Math.max(0.42, c.L - 0.07);
  const C = Math.min(0.2, c.C * 1.06);
  return oklchToHex(L, C, c.h) || hex;
}
