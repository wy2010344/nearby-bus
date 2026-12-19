/**
 * 分享当前视角：把「初始点 + 半径 + 选择栈 + 显示设置」编码进 URL hash，
 * 打开链接即可还原同一片区域。纯函数，便于单测。
 *
 * 格式示例：#v=1&o=25.03650,102.71300,500&s=l,13%E8%B7%AF;s,n123,25.03000,102.71000&t=day&b=0&l=0
 */
import { clampRadius } from './radius.ts';
import type { SelectionItem } from './types.ts';

export type SharedTheme = 'auto' | 'day' | 'night';

export interface SharedView {
  lat: number;
  lon: number;
  radius: number;
  stack: SelectionItem[];
  theme?: SharedTheme;
  basemap?: boolean;
  labels?: boolean;
}

const MAX_STACK = 24;

function coord(v: number): string {
  return Number.isFinite(v) ? v.toFixed(5) : '';
}

export function encodeView(view: SharedView): string {
  const parts: string[] = [
    'v=1',
    `o=${coord(view.lat)},${coord(view.lon)},${Math.round(clampRadius(view.radius))}`,
  ];
  const stack = (view.stack || []).slice(0, MAX_STACK).filter((s) => s && s.key);
  if (stack.length) {
    parts.push(
      's=' +
        stack
          .map((it) => {
            if (it.kind === 'line') return `l,${encodeURIComponent(it.key)}`;
            const lat = typeof it.lat === 'number' && Number.isFinite(it.lat) ? coord(it.lat) : '';
            const lon = typeof it.lon === 'number' && Number.isFinite(it.lon) ? coord(it.lon) : '';
            return `s,${encodeURIComponent(it.key)},${lat},${lon}`;
          })
          .join(';'),
    );
  }
  if (view.theme === 'auto' || view.theme === 'day' || view.theme === 'night') parts.push(`t=${view.theme}`);
  if (view.basemap === false) parts.push('b=0');
  if (view.labels === false) parts.push('l=0');
  return parts.join('&');
}

export function decodeView(hash: string): SharedView | null {
  const raw = String(hash || '')
    .trim()
    .replace(/^#/, '')
    .replace(/^\?/, '');
  if (!raw) return null;
  const params = new Map<string, string>();
  for (const part of raw.split('&')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    params.set(part.slice(0, eq), part.slice(eq + 1));
  }
  if (params.get('v') !== '1') return null;

  const o = (params.get('o') || '').split(',');
  if (o.length < 3 || o.slice(0, 3).some((s) => s.trim() === '')) return null;
  const lat = Number(o[0]);
  const lon = Number(o[1]);
  const r = Number(o[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(r)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;

  const stack: SelectionItem[] = [];
  for (const token of (params.get('s') || '').split(';')) {
    if (!token) continue;
    const segs = token.split(',');
    const kind = segs[0];
    if (kind !== 'l' && kind !== 's') continue;
    let key = segs[1] || '';
    try {
      key = decodeURIComponent(key);
    } catch {
      /* 保留原样 */
    }
    key = key.trim();
    if (!key) continue;
    if (kind === 'l') {
      stack.push({ kind: 'line', key });
    } else {
      const item: SelectionItem = { kind: 'stop', key };
      if (segs[2] != null && segs[3] != null && segs[2] !== '' && segs[3] !== '') {
        const la = Number(segs[2]);
        const lo = Number(segs[3]);
        if (Number.isFinite(la) && Number.isFinite(lo) && Math.abs(la) <= 90 && Math.abs(lo) <= 180) {
          item.lat = la;
          item.lon = lo;
        }
      }
      stack.push(item);
    }
    if (stack.length >= MAX_STACK) break;
  }

  const view: SharedView = { lat, lon, radius: clampRadius(r), stack };
  const t = params.get('t');
  if (t === 'auto' || t === 'day' || t === 'night') view.theme = t;
  if (params.has('b')) view.basemap = params.get('b') !== '0';
  if (params.has('l')) view.labels = params.get('l') !== '0';
  return view;
}
