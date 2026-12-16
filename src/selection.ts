/**
 * 选择层级与地图区域的纯函数。
 *
 * 唯一事实来源只有两样：
 *   1. 初始点 origin（lat / lon / radius）
 *   2. 选择栈 stack（线路 / 站点交替，站点带坐标）
 *
 * 地图上要展示哪些区域完全由 deriveAnchors 从这两样推出来：
 *   初始点一片；之后每选中一个落在「当前生效区域」半径外的站点，就以它为圆心再多一片。
 * 换掉某一级选择时，栈被截断，被去掉的站点对应的区域自然不再出现在推导结果里，
 * 不需要对地图模型做任何 add / remove 之类的副作用操作。
 */
import { haversine } from './transit.ts';
import type { Anchor, LatLon, SelectionItem } from './types.ts';

export interface SelectionLookup {
  getLine(
    key: string,
  ): { stopKeys?: string[]; dirs?: Array<{ allStops?: Array<{ key: string }> }> } | null | undefined;
  getStop(key: string): { lines?: string[]; lineKey?: string } | null | undefined;
}

/** 区域键：同一圆心 + 半径只算一片 */
export function areaKey(center: LatLon, radius: number): string {
  return `${center.lat.toFixed(5)},${center.lon.toFixed(5)},${Math.round(radius)}`;
}

function lastIndexOfKind(stack: readonly SelectionItem[], kind: SelectionItem['kind']): number {
  for (let i = stack.length - 1; i >= 0; i--) if (stack[i].kind === kind) return i;
  return -1;
}

/** 某个条目所在「下一层」的候选集合（线路 → 这条线的站；站点 → 经过该站的线） */
export function nextCandidates(
  item: SelectionItem,
  lookup: SelectionLookup,
): { kind: SelectionItem['kind']; keys: Set<string> } {
  if (item.kind === 'line') {
    const line = lookup.getLine(item.key);
    const keys = new Set<string>();
    for (const k of line?.stopKeys || []) keys.add(k);
    for (const d of line?.dirs || []) {
      for (const st of d.allStops || []) keys.add(st.key);
    }
    return { kind: 'stop', keys };
  }
  const stop = lookup.getStop(item.key);
  const keys = new Set<string>(stop?.lines || []);
  if (stop?.lineKey) keys.add(stop.lineKey);
  return { kind: 'line', keys };
}

/**
 * 把新选择放进栈里（不修改原栈）：
 *   - 已经选过同一条：切回它所在的那一层，更深层清掉；
 *   - 命中某层条目的下一层候选：放进那一层的下一层（截断更深层）；
 *   - 都不命中：替换同类型最深的一层（截断更深层）。
 */
export function placeSelection(
  stack: readonly SelectionItem[],
  item: SelectionItem | null | undefined,
  lookup: SelectionLookup,
): SelectionItem[] {
  if (!item) return stack.slice();
  const existing = stack.findIndex((s) => s.kind === item.kind && s.key === item.key);
  if (existing >= 0) return stack.slice(0, existing + 1);

  for (let i = stack.length - 1; i >= 0; i--) {
    const cand = nextCandidates(stack[i], lookup);
    if (cand.kind === item.kind && cand.keys.has(item.key)) {
      return [...stack.slice(0, i + 1), item];
    }
  }
  const idx = lastIndexOfKind(stack, item.kind);
  if (idx < 0) return [...stack, item];
  return [...stack.slice(0, idx), item];
}

/**
 * 从初始点与选择栈推导出地图上应该显示的查询区域。
 * 每个站点条目：如果它离「当前生效圆心」超过半径，就成为一个新区域的圆心。
 */
export function deriveAnchors(
  origin: LatLon & { radius: number },
  stack: readonly SelectionItem[],
): Anchor[] {
  const radius = origin.radius;
  const anchors: Anchor[] = [
    {
      key: areaKey(origin, radius),
      kind: 'origin',
      center: { lat: origin.lat, lon: origin.lon },
      radius,
    },
  ];
  let active = anchors[0];
  for (const item of stack) {
    if (item.kind !== 'stop') continue;
    const lat = item.lat;
    const lon = item.lon;
    if (typeof lat !== 'number' || typeof lon !== 'number') continue;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const d = Math.round(haversine(active.center.lat, active.center.lon, lat, lon));
    if (d <= radius + 1) continue; // 仍在当前生效范围内：不用另开一片
    const anchor: Anchor = {
      key: areaKey({ lat, lon }, radius),
      kind: 'stop',
      stopKey: item.key,
      center: { lat, lon },
      radius,
    };
    anchors.push(anchor);
    active = anchor;
  }
  return anchors;
}
