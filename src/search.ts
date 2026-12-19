/**
 * 本地搜索：在当前已加载的线路 / 站点里按线路号、线路名、站名匹配。
 * 纯函数，不依赖 DOM 或网络；排序规则确定（完全匹配 → 前缀 → 包含，同级按距离 / 名称）。
 */
import type { Line, StopInfo } from './types.ts';

export interface SearchHit {
  type: 'line' | 'stop';
  key: string;
  score: number;
}

function norm(s: unknown): string {
  return String(s ?? '')
    .toLowerCase()
    .replace(/\s+/g, '');
}

function stripLu(s: string): string {
  return s.replace(/路$/, '');
}

/** 线路匹配得分：越小越匹配，-1 表示不匹配 */
export function lineMatchScore(line: Pick<Line, 'key' | 'ref' | 'badge' | 'title' | 'names'>, rawQuery: string): number {
  const q = norm(rawQuery);
  if (!q) return -1;
  const badge = norm(line.badge);
  const ref = norm(line.ref);
  const title = norm(line.title);
  const key = norm(line.key);
  const qShort = stripLu(q);
  const shortBadge = stripLu(badge);
  const shortRef = stripLu(ref);

  if (badge === q || (ref && ref === q) || key === q) return 0;
  if (qShort && (shortBadge === qShort || (shortRef && shortRef === qShort))) return 0.4;
  if (badge.startsWith(q) || (ref && ref.startsWith(q)) || key.startsWith(q)) return 1;
  if (qShort && (shortBadge.startsWith(qShort) || (shortRef && shortRef.startsWith(qShort)))) return 1.4;
  if (title.includes(q) || (line.names || []).some((n) => norm(n).includes(q))) return 2;
  if (badge.includes(q) || (ref && ref.includes(q))) return 2.6;
  if (key.includes(q)) return 3.2;
  return -1;
}

/** 站名匹配得分：越小越匹配，-1 表示不匹配 */
export function stopMatchScore(stop: Pick<StopInfo, 'name'>, rawQuery: string): number {
  const q = norm(rawQuery);
  if (!q) return -1;
  const name = norm(stop.name);
  if (!name || name === '未命名站点') return -1;
  if (name === q) return 0.8;
  if (name.startsWith(q)) return 1.2;
  if (name.includes(q)) return 2.2;
  return -1;
}

/**
 * 同时在线路与站点里搜索，返回按匹配度排序的前 limit 条。
 * 同名站只留一个（优先半径内、距离更近的）。
 */
export function searchAll(
  lines: readonly Line[],
  stops: readonly StopInfo[],
  rawQuery: string,
  limit = 8,
): SearchHit[] {
  const q = norm(rawQuery);
  if (!q || limit <= 0) return [];

  const lineHits: Array<SearchHit & { badgeLen: number }> = [];
  for (const line of lines) {
    const score = lineMatchScore(line, rawQuery);
    if (score < 0) continue;
    lineHits.push({ type: 'line', key: line.key, score, badgeLen: norm(line.badge).length });
  }
  lineHits.sort(
    (a, b) =>
      a.score - b.score ||
      a.badgeLen - b.badgeLen ||
      a.key.localeCompare(b.key, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }),
  );

  const bestStop = new Map<string, { hit: SearchHit; dist: number }>();
  for (const stop of stops) {
    const score = stopMatchScore(stop, rawQuery);
    if (score < 0) continue;
    const nameKey = norm(stop.name);
    const d = Number(stop.dist);
    const dist = (Number.isFinite(d) ? d : 1e9) + (stop.inRadius === false ? 1e5 : 0);
    const prev = bestStop.get(nameKey);
    if (!prev || score < prev.hit.score || (score === prev.hit.score && dist < prev.dist)) {
      bestStop.set(nameKey, { hit: { type: 'stop', key: stop.key, score }, dist });
    }
  }
  const stopHits = [...bestStop.values()].map((v) => ({ ...v.hit, _dist: v.dist }));
  stopHits.sort(
    (a, b) =>
      a.score - b.score ||
      a._dist - b._dist ||
      a.key.localeCompare(b.key, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }),
  );

  const merged: Array<SearchHit & { tie: number }> = [
    ...lineHits.map((h, i) => ({ type: h.type, key: h.key, score: h.score, tie: i })),
    ...stopHits.map((h, i) => ({ type: h.type, key: h.key, score: h.score, tie: i + 1000 })),
  ];
  merged.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    if (a.type !== b.type) return a.type === 'line' ? -1 : 1;
    return a.tie - b.tie;
  });
  return merged.slice(0, limit).map(({ type, key, score }) => ({ type, key, score }));
}

/** 按站名精确查找（忽略大小写与空白）：同名时优先半径内、更近的站点 */
export function findStopByName(stops: readonly StopInfo[], rawName: string): StopInfo | null {
  const q = norm(rawName);
  if (!q) return null;
  let best: StopInfo | null = null;
  let bestRank = Infinity;
  for (const stop of stops) {
    if (norm(stop.name) !== q) continue;
    const d = Number(stop.dist);
    const rank = (Number.isFinite(d) ? d : 1e9) + (stop.inRadius === false ? 1e5 : 0);
    if (rank < bestRank) {
      best = stop;
      bestRank = rank;
    }
  }
  return best;
}

/** 按站名取全部同名站点（上行 / 下行可能是不同站台 key），半径内、近的在前 */
export function findStopsByName(stops: readonly StopInfo[], rawName: string): StopInfo[] {
  const q = norm(rawName);
  if (!q) return [];
  return stops
    .filter((stop) => norm(stop.name) === q)
    .sort((a, b) => {
      const da = Number(a.dist);
      const db = Number(b.dist);
      const ra = (Number.isFinite(da) ? da : 1e9) + (a.inRadius === false ? 1e5 : 0);
      const rb = (Number.isFinite(db) ? db : 1e9) + (b.inRadius === false ? 1e5 : 0);
      return ra - rb || a.key.localeCompare(b.key);
    });
}
