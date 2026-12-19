/**
 * A → B 换乘查询（纯本地计算，不额外联网）：
 *   - 直达：某条线路的某个方向按站序先经过 A 再经过 B；
 *   - 一次换乘：线路 1 从 A 坐 C 站，换线路 2 从 C 坐到 B（同站换乘）。
 * 只依据当前已加载线路的全程站序（dirs[].allStops）。
 */
import type { Line } from './types.ts';

export interface TripLeg {
  lineKey: string;
  fromKey: string;
  toKey: string;
  /** 乘坐几站（站序号之差） */
  stops: number;
  /** 方向描述（如「甲站 → 乙站」） */
  dir: string;
}

export interface DirectTrip {
  lineKey: string;
  stops: number;
  dir: string;
}

export interface TransferTrip {
  first: TripLeg;
  second: TripLeg;
  transferKey: string;
  totalStops: number;
}

export interface TripPlan {
  fromKey: string;
  toKey: string;
  direct: DirectTrip[];
  transfers: TransferTrip[];
}

/** 某个方向序列里，从 fromKey 往后坐到 toKey 的最少站数；到不了返回 -1 */
export function forwardGap(seq: readonly string[], fromKey: string, toKey: string): number {
  if (!fromKey || !toKey || fromKey === toKey) return -1;
  let best = -1;
  for (let i = 0; i < seq.length; i++) {
    if (seq[i] !== fromKey) continue;
    for (let j = i + 1; j < seq.length; j++) {
      if (seq[j] !== toKey) continue;
      const gap = j - i;
      if (best < 0 || gap < best) best = gap;
      break;
    }
  }
  return best;
}

function seqOf(d: { allStops?: Array<{ key: string }> }): string[] {
  return (d.allStops || []).map((s) => s.key);
}

/** 一条线路所有方向里，从 fromKey 到 toKey 的最短前进乘车段 */
export function bestForwardLeg(
  line: Line,
  fromKey: string,
  toKey: string,
): { stops: number; dir: string } | null {
  let best: { stops: number; dir: string } | null = null;
  for (const d of line.dirs || []) {
    const gap = forwardGap(seqOf(d), fromKey, toKey);
    if (gap < 0) continue;
    if (!best || gap < best.stops) best = { stops: gap, dir: d.dir || '' };
  }
  return best;
}

export interface PlanTripOptions {
  maxTransfers?: number;
  limit?: number;
}

export function planTrip(
  lines: readonly Line[],
  fromKey: string,
  toKey: string,
  { maxTransfers = 1, limit = 8 }: PlanTripOptions = {},
): TripPlan {
  const plan: TripPlan = { fromKey, toKey, direct: [], transfers: [] };
  if (!fromKey || !toKey || fromKey === toKey) return plan;

  for (const line of lines) {
    const leg = bestForwardLeg(line, fromKey, toKey);
    if (leg) plan.direct.push({ lineKey: line.key, stops: leg.stops, dir: leg.dir });
  }
  plan.direct.sort(
    (a, b) =>
      a.stops - b.stops ||
      a.lineKey.localeCompare(b.lineKey, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }),
  );
  if (plan.direct.length > limit) plan.direct.length = limit;

  if (maxTransfers < 1) return plan;

  const transfers = new Map<string, TransferTrip>();
  for (const l1 of lines) {
    for (const d1 of l1.dirs || []) {
      const seq = seqOf(d1);
      for (let i = 0; i < seq.length; i++) {
        if (seq[i] !== fromKey) continue;
        for (let j = i + 1; j < seq.length; j++) {
          const c = seq[j];
          if (c === fromKey || c === toKey) continue;
          const firstStops = j - i;
          if (firstStops >= limit && transfers.size >= limit) continue;
          for (const l2 of lines) {
            if (l2.key === l1.key) continue;
            const leg2 = bestForwardLeg(l2, c, toKey);
            if (!leg2) continue;
            const key = `${l1.key}\u0000${c}\u0000${l2.key}`;
            const totalStops = firstStops + leg2.stops;
            const prev = transfers.get(key);
            if (!prev || totalStops < prev.totalStops) {
              transfers.set(key, {
                first: { lineKey: l1.key, fromKey, toKey: c, stops: firstStops, dir: d1.dir || '' },
                second: { lineKey: l2.key, fromKey: c, toKey, stops: leg2.stops, dir: leg2.dir },
                transferKey: c,
                totalStops,
              });
            }
          }
        }
      }
    }
  }
  plan.transfers = [...transfers.values()].sort(
    (a, b) =>
      a.totalStops - b.totalStops ||
      a.first.lineKey.localeCompare(b.first.lineKey, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }) ||
      a.second.lineKey.localeCompare(b.second.lineKey, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }),
  );
  if (plan.transfers.length > limit) plan.transfers.length = limit;
  return plan;
}

/**
 * 同名站点常有多个站台（上行 / 下行各有一个站点 key）：
 * 起点、终点各给一组候选站 key，合并所有组合里最好的直达 / 一次换乘方案。
 */
export function planTripMany(
  lines: readonly Line[],
  fromKeys: readonly string[],
  toKeys: readonly string[],
  opts: PlanTripOptions = {},
): TripPlan {
  const limit = opts.limit ?? 8;
  const froms = [...new Set(fromKeys.filter(Boolean))];
  const tos = [...new Set(toKeys.filter(Boolean))];
  const direct = new Map<string, DirectTrip>();
  const transfers = new Map<string, TransferTrip>();
  let bestFrom = froms[0] || '';
  let bestTo = tos[0] || '';
  let bestStops = Infinity;
  for (const fk of froms) {
    for (const tk of tos) {
      if (fk === tk) continue;
      const one = planTrip(lines, fk, tk, opts);
      for (const d of one.direct) {
        const prev = direct.get(d.lineKey);
        if (!prev || d.stops < prev.stops) direct.set(d.lineKey, d);
        if (d.stops < bestStops) {
          bestStops = d.stops;
          bestFrom = fk;
          bestTo = tk;
        }
      }
      for (const t of one.transfers) {
        const key = `${t.first.lineKey}\u0000${t.transferKey}\u0000${t.second.lineKey}`;
        const prev = transfers.get(key);
        if (!prev || t.totalStops < prev.totalStops) transfers.set(key, t);
        if (t.totalStops < bestStops) {
          bestStops = t.totalStops;
          bestFrom = fk;
          bestTo = tk;
        }
      }
    }
  }
  const directList = [...direct.values()].sort(
    (a, b) =>
      a.stops - b.stops ||
      a.lineKey.localeCompare(b.lineKey, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }),
  );
  const transferList = [...transfers.values()].sort(
    (a, b) =>
      a.totalStops - b.totalStops ||
      a.first.lineKey.localeCompare(b.first.lineKey, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }) ||
      a.second.lineKey.localeCompare(b.second.lineKey, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }),
  );
  return {
    fromKey: bestFrom,
    toKey: bestTo,
    direct: directList.slice(0, limit),
    transfers: transferList.slice(0, limit),
  };
}
