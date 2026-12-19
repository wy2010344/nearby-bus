/**
 * 「N 站内可达」：从选中站点出发，沿线路站序前进，最多坐 maxSteps 站能到哪些站。
 * 换乘不额外计步：到达换乘站后可以直接接着走它后面线路的下一站。
 * 纯函数；图可在多次计算间复用（buildReachGraph → computeReach）。
 */
import type { Line } from './types.ts';

/** 邻接表：站 key → 该站后面紧邻的下一站（来自所有线路的所有方向） */
export function buildReachGraph(lines: readonly Line[]): Map<string, Set<string>> {
  const adj = new Map<string, Set<string>>();
  const add = (a: string, b: string): void => {
    let set = adj.get(a);
    if (!set) {
      set = new Set<string>();
      adj.set(a, set);
    }
    set.add(b);
  };
  for (const line of lines) {
    for (const dir of line.dirs || []) {
      const stops = dir.allStops || [];
      for (let i = 0; i + 1 < stops.length; i++) add(stops[i].key, stops[i + 1].key);
    }
  }
  return adj;
}

/**
 * 从 fromKey 出发的 BFS：返回 站 key → 最少站数（含起点 0）。
 * 方向按线路行驶方向；同一站点可在任意线路间换乘，不额外增加站数。
 */
export function computeReach(
  lines: readonly Line[],
  fromKey: string,
  maxSteps: number,
  graph?: Map<string, Set<string>>,
): Map<string, number> {
  const out = new Map<string, number>();
  if (!fromKey || !Number.isFinite(maxSteps) || maxSteps <= 0) return out;
  const adj = graph ?? buildReachGraph(lines);
  if (!adj.has(fromKey)) return out;
  out.set(fromKey, 0);
  let frontier: string[] = [fromKey];
  let depth = 0;
  while (frontier.length && depth < maxSteps) {
    depth++;
    const next: string[] = [];
    for (const key of frontier) {
      const neighbors = adj.get(key);
      if (!neighbors) continue;
      for (const n of neighbors) {
        if (out.has(n)) continue;
        out.set(n, depth);
        next.push(n);
      }
    }
    frontier = next;
  }
  return out;
}

/** 按最多 maxSteps 站汇总：各站最少站数（不含起点） */
export function reachableStops(
  lines: readonly Line[],
  fromKey: string,
  maxSteps: number,
): Array<{ key: string; steps: number }> {
  const map = computeReach(lines, fromKey, maxSteps);
  const list: Array<{ key: string; steps: number }> = [];
  for (const [key, steps] of map) {
    if (key !== fromKey && steps > 0) list.push({ key, steps });
  }
  return list;
}
