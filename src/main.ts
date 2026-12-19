/**
 * 附近公交线网 · 页面主逻辑
 *
 * 流程：定位 / 选点 / 快捷地点 → 半径内公交站 → 经过的线路 → 不重复配色 → 叠在真实底图上
 * 数据：Overpass API（公共镜像，带本地 IndexedDB 缓存）+ 内置示例快照（data/demo-data.js，离线可用）
 */
import { queryOverpass, queryCityOverpass } from './overpass.ts';
import { amapCovers, amapKey, hasAmapKey, queryAmapRaw, setAmapKey } from './amap.ts';
import { CITIES, cityById, findCity } from './cities.ts';
import { buildModel, buildConflictGraph, compactRaw, summarizeRaw } from './transit.ts';
import { placeSelection, deriveAnchors, areaKey } from './selection.ts';
import type { SelectionLookup } from './selection.ts';
import { searchAll, findStopsByName } from './search.ts';
import type { SearchHit } from './search.ts';
import { computeReach } from './reach.ts';
import { planTripMany } from './trip.ts';
import type { TripPlan } from './trip.ts';
import { encodeView, decodeView } from './share.ts';
import { assignColors, adaptColorForTheme } from './colors.ts';
import { assignOffsets } from './offsets.ts';
import {
  clampRadius,
  sliderToRadius,
  radiusToSlider,
  formatRadius,
  R_DEFAULT,
  SLIDER_STEPS,
} from './radius.ts';
import {
  cacheGet,
  cacheSet,
  cityGet,
  citySet,
  clearLocalCaches,
  deleteCityCache,
  listCityCaches,
} from './cache.ts';
import type { CityCacheEntry, CityCacheInfo, CityCacheValue, PointCacheEntry } from './cache.ts';
import { createMapView, BASEMAP_ICONS } from './mapview.ts';
import type { HoverHit, MapViewAPI } from './mapview.ts';
import { createThemeController } from './theme.ts';
import type { ResolvedTheme, ThemeMode } from './theme.ts';
import { initPWA } from './pwa.ts';
import type {
  LatLon,
  Line,
  Model,
  RawData,
  RawSummary,
  Scene,
  SelectionItem,
  Stop,
  StopInfo,
} from './types.ts';

interface DemoMeta {
  lat: number;
  lon: number;
  radius: number;
  label?: string;
  mirror?: string;
  osmTimestamp?: string;
  capturedAt?: number;
}

interface DemoData {
  meta: DemoMeta;
  raw: RawData;
}

declare global {
  interface Window {
    __NEARBY_BUS_DEMO__?: DemoData;
    __nearbyBus?: unknown;
  }
}

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_RADIUS = R_DEFAULT;
const ALONG_STOP_LIMIT = 40; // 线路详情里最多列出多少个沿途站点

const ICONS: Record<string, string> = {
  route:
    '<circle cx="5.5" cy="18.5" r="2"/><circle cx="18.5" cy="5.5" r="2"/><path d="M7.4 17.3 11 11l4 3.4 2.7-6.9"/>',
  pin: '<path d="M12 21s-6.5-5.6-6.5-10.2a6.5 6.5 0 1 1 13 0C18.5 15.4 12 21 12 21z"/><circle cx="12" cy="10.6" r="2.2"/>',
  bus: '<rect x="5" y="3.5" width="14" height="14" rx="3"/><path d="M5 10.5h14"/><circle cx="8.5" cy="20" r="1.3"/><circle cx="15.5" cy="20" r="1.3"/><path d="M8.2 14h.01M15.8 14h.01"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  warn: '<path d="M12 4 3.5 19h17z"/><path d="M12 10v4.2M12 16.8h.01"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.2 5.2l1.4 1.4M17.4 17.4l1.4 1.4M18.8 5.2l-1.4 1.4M6.6 17.4l-1.4 1.4"/>',
  moon: '<path d="M20 14.2A8.2 8.2 0 0 1 9.8 4 8.5 8.5 0 1 0 20 14.2z"/>',
  half: '<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor" stroke="none"/>',
};

/* ---------------- 小工具 ---------------- */

function h(tag: string, attrs: Record<string, any> = {}, ...children: unknown[]): HTMLElement {
  const el = document.createElement(tag) as HTMLElement & Record<string, any>;
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'text') el.textContent = v;
    else if (k in el) {
      try {
        el[k] = v;
      } catch {
        el.setAttribute(k, v);
      }
    } else el.setAttribute(k, v);
  }
  for (const c of (children as unknown[]).flat(Infinity)) {
    if (c == null || c === false || c === '') continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function icon(name: string, cls = ''): HTMLElement {
  const span = document.createElement('span');
  if (cls) span.className = cls;
  span.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`;
  return span;
}

function tint(hex: string, alphaHex = '2e'): string {
  return /^#[0-9a-f]{6}$/i.test(hex || '') ? `${hex}${alphaHex}` : 'rgba(148,163,184,.15)';
}

/** 向白色混合，给深色面板上的彩色字提亮（地图上的线仍用原色） */
function lighten(hex: string, k = 0.32): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return hex || '#cbd5e1';
  const n = parseInt(m[1], 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.round(v + (255 - v) * k));
  return `#${ch.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

function fmtTime(iso: string | number | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  try {
    return d.toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return d.toISOString().slice(5, 16).replace('T', ' ');
  }
}

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`页面缺少元素 #${id}`);
  return el as T;
}

const els = {
  panel: byId<HTMLElement>('panel'),
  map: byId<HTMLElement>('map'),
  notice: byId<HTMLElement>('notice'),
  stats: byId<HTMLElement>('stats'),
  tabs: byId<HTMLElement>('tabs'),
  list: byId<HTMLElement>('list'),
  inpRadius: byId<HTMLInputElement>('inp-radius'),
  rngRadius: byId<HTMLInputElement>('rng-radius'),
  coord: byId<HTMLElement>('coord-line'),
  footSource: byId<HTMLElement>('foot-source'),
  footAttr: byId<HTMLElement>('foot-attr'),
  selChain: byId<HTMLElement>('sel-chain'),
  btnLocate: byId<HTMLButtonElement>('btn-locate'),
  btnPick: byId<HTMLButtonElement>('btn-pick'),
  btnRefresh: byId<HTMLButtonElement>('btn-refresh'),
  btnBasemap: byId<HTMLButtonElement>('btn-basemap'),
  btnTheme: byId<HTMLButtonElement>('btn-theme'),
  btnSettings: byId<HTMLButtonElement>('btn-settings'),
  btnSheet: byId<HTMLButtonElement>('btn-sheet'),
  sheetSummary: byId<HTMLElement>('sheet-summary'),
  sheetAction: byId<HTMLElement>('sheet-action'),
  tip: byId<HTMLDivElement>('tip'),
  toast: byId<HTMLDivElement>('toast'),
  dlgSettings: byId<HTMLDialogElement>('dlg-settings'),
  formSettings: byId<HTMLFormElement>('settings-form'),
  inpAmapKey: byId<HTMLInputElement>('inp-amap-key'),
  amapKeyStatus: byId<HTMLElement>('amap-key-status'),
  btnKeyEye: byId<HTMLButtonElement>('btn-amap-key-eye'),
  btnAmapClear: byId<HTMLButtonElement>('btn-amap-clear'),
  btnAmapSave: byId<HTMLButtonElement>('btn-amap-save'),
  btnSettingsClose: byId<HTMLButtonElement>('btn-settings-close'),
  btnSettingsCancel: byId<HTMLButtonElement>('btn-settings-cancel'),
  btnCacheClear: byId<HTMLButtonElement>('btn-cache-clear'),
  storageUsage: byId<HTMLElement>('storage-usage'),
  btnCityListRefresh: byId<HTMLButtonElement>('btn-city-list-refresh'),
  cityCacheList: byId<HTMLElement>('city-cache-list'),
  selCityDownload: byId<HTMLSelectElement>('sel-city-download'),
  btnCityDownload: byId<HTMLButtonElement>('btn-city-download'),
  inpSearch: byId<HTMLInputElement>('inp-search'),
  btnSearchClear: byId<HTMLButtonElement>('btn-search-clear'),
  searchResults: byId<HTMLElement>('search-results'),
  btnLabels: byId<HTMLButtonElement>('btn-labels'),
  btnTrip: byId<HTMLButtonElement>('btn-trip'),
  btnShare: byId<HTMLButtonElement>('btn-share'),
  dlgShare: byId<HTMLDialogElement>('dlg-share'),
  inpShareUrl: byId<HTMLInputElement>('inp-share-url'),
  btnShareCopy: byId<HTMLButtonElement>('btn-share-copy'),
  btnSharePng: byId<HTMLButtonElement>('btn-share-png'),
  btnShareDone: byId<HTMLButtonElement>('btn-share-done'),
  btnShareClose: byId<HTMLButtonElement>('btn-share-close'),
  dlgTrip: byId<HTMLDialogElement>('dlg-trip'),
  tripForm: byId<HTMLFormElement>('trip-form'),
  inpTripFrom: byId<HTMLInputElement>('inp-trip-from'),
  inpTripTo: byId<HTMLInputElement>('inp-trip-to'),
  tripStopList: byId<HTMLDataListElement>('trip-stop-list'),
  tripResults: byId<HTMLElement>('trip-results'),
  btnTripClose: byId<HTMLButtonElement>('btn-trip-close'),
  btnTripDone: byId<HTMLButtonElement>('btn-trip-done'),
};

/* ---------------- 类型 ---------------- */

type SourceKind = 'demo' | 'live' | 'cache' | 'city' | 'amap';

interface SourceInfo {
  kind: SourceKind;
  label?: string;
  cityId?: string;
  summary?: RawSummary | null;
  mirror?: string | null;
  elapsedMs?: number;
  osmTimestamp?: string | null;
  capturedAt?: number;
  /** 高德城市名（补全全程站点用） */
  cityName?: string;
  /** 高德结果来自本机按点缓存 */
  cached?: boolean;
}

interface AreaRecord {
  key: string;
  center: LatLon;
  radius: number;
  raw: RawData;
  source: SourceInfo;
  model: Model;
  /** 高德渐进结果：线路还没拉全，下一次 reconcile 会继续补齐 */
  partial?: boolean;
}

interface LoadingState {
  kind: 'city' | 'point';
  cityId: string | null;
  areaKey: string | null;
  controller: AbortController;
  startedAt: number;
  mirror: string | null;
  attempt: number;
  tickTimer: number;
  /** 当前正在查询的数据源：OSM（Overpass）或高德回退 */
  provider: 'osm' | 'amap';
}

interface AppState {
  /** 唯一事实来源：初始查询点（含半径）+ 多级选择栈 */
  origin: LatLon & { radius: number };
  center: LatLon;
  radius: number;
  radiusPref: number;
  /** 区域键 → { key, center, radius, raw, source, model }（查询结果缓存） */
  areaStore: Map<string, AreaRecord>;
  /** 当前地图上显示的区域模型（推导结果，不手工增删） */
  models: Model[];
  /** 上次推给 mapView 的模型列表，用于跳过重复重建 */
  appliedModels: Model[] | null;
  /** 上次应用到地图视角的 {lat, lon, radius} */
  viewScene: Scene | null;
  /** 最新一片区域的模型（面板列表用） */
  model: Model | null;
  lineByKey: Map<string, Line>;
  /** 最新一片区域半径内的站点 */
  stopByKey: Map<string, Stop>;
  /** 所有当前显示区域的站点索引（含沿途站） */
  stopInfoByKey: Map<string, StopInfo>;
  source: SourceInfo | null;
  loading: LoadingState | null;
  error: { message: string; kind: 'city' | 'point'; offline?: boolean } | null;
  hint: string;
  selectedLine: string | null;
  selectedStop: string | null;
  /** 多级选择栈：[{kind:'line'|'stop', key, lat?, lon?}]，层级规则 线路 → 该线的站 → 该站的线 → … */
  selStack: SelectionItem[];
  tab: 'lines' | 'stops';
  pickMode: boolean;
  locating: boolean;
  basemapVisible: boolean;
  /** 地图上是否显示线路号标注（碰撞避让） */
  lineLabels: boolean;
  /** N 站可达：0 关闭；1 / 3 / 5 表示从最后一个选中站点最多坐几站 */
  reachSteps: number;
  theme: ResolvedTheme;
  themeMode: ThemeMode;
  /** 沿途站点索引（含半径外的）：key → 站点信息 */
  alongStopByKey: Map<string, StopInfo>;
  /** 线路 key → 颜色（跨区域保持同色） */
  lineColors: Map<string, string>;
}

/* ---------------- 移动端底部抽屉：收起 / 展开 ---------------- */

const SHEET_PREF_KEY = 'nearby-bus:sheet-collapsed';
const mqMobile = window.matchMedia('(max-width: 860px)');
const isMobileSheet = () => mqMobile.matches;
let sheetCollapsed = false;
let pickCollapsedSheet = false; // 进入选点模式时是否由程序自动收起了面板

function loadSheetPref(): boolean {
  try {
    return localStorage.getItem(SHEET_PREF_KEY) === '1';
  } catch {
    return false;
  }
}

function saveSheetPref(v: boolean): void {
  try {
    localStorage.setItem(SHEET_PREF_KEY, v ? '1' : '0');
  } catch {
    /* ignore */
  }
}

function renderSheet(): void {
  if (!els.btnSheet) return;
  const radiusText = formatRadius(state.radius);
  let sum = '';
  if (state.loading) {
    sum = state.loading.kind === 'city' ? '正在下载全市公交…' : '正在查询…';
  } else if (state.model) {
    const st = state.model.stats;
    sum = `${st.stopCount} 站 · ${st.lineCount} 线 · ${radiusText}`;
    const chain = state.selStack.length;
    if (chain) {
      const top = selTop();
      if (top?.kind === 'line') {
        const l = state.lineByKey.get(top.key) || mapView.getLine(top.key);
        if (l) sum = `已选 ${l.badge} 路 · ${st.lineCount} 线${chain > 1 ? ` · ${chain} 层` : ''}`;
      } else if (top?.kind === 'stop') {
        const st = findStopInfo(top.key);
        if (st) sum = `${st.name} · ${st.lines?.length ?? 0} 条线经过${chain > 1 ? ` · ${chain} 层` : ''}`;
      }
    }
  } else {
    sum = `${radiusText} 范围`;
  }
  els.sheetSummary.textContent = sum;
  els.sheetAction.textContent = sheetCollapsed ? '展开面板' : '收起看地图';
  els.btnSheet.title = sheetCollapsed ? '展开面板' : '收起面板，查看整张地图';
  els.btnSheet.setAttribute('aria-label', sheetCollapsed ? '展开线路面板' : '收起面板，查看整张地图');
  syncLabelInsets();
}

/** 线路号标注避让时排除面板 / 底部抽屉遮挡的区域，标签只放在真正看得见的地图上 */
function syncLabelInsets(): void {
  let left = 0;
  let right = 0;
  let top = 0;
  let bottom = 0;
  const r = els.panel?.getBoundingClientRect();
  if (r && r.width > 0 && r.height > 0) {
    if (isMobileSheet()) {
      bottom = Math.max(0, window.innerHeight - r.top + 6);
    } else {
      left = Math.max(0, r.right + 6);
    }
  }
  mapView.setLabelInsets({ left, top, right, bottom });
}

function setSheetCollapsed(collapsed: boolean, { persist = true } = {}): void {
  sheetCollapsed = !!collapsed;
  els.panel.classList.toggle('is-collapsed', sheetCollapsed);
  document.body.classList.toggle('sheet-collapsed', sheetCollapsed);
  els.btnSheet.setAttribute('aria-expanded', sheetCollapsed ? 'false' : 'true');
  renderSheet();
  if (persist) saveSheetPref(sheetCollapsed);
}

/** 面板展开后会挡住屏幕下半部分，重新框选当前范围，让圆落在可见区域里 */
function refitForSheet(): void {
  if (!isMobileSheet() || !state.model || state.loading) return;
  mapView.fit({ lat: state.center.lat, lon: state.center.lon, radius: state.radius }, true);
}

/* ---------------- 范围半径 ---------------- */

const RADIUS_PREF_KEY = 'nearby-bus:radius';

function loadRadiusPref(): number {
  try {
    const v = Number(localStorage.getItem(RADIUS_PREF_KEY));
    return Number.isFinite(v) && v > 0 ? clampRadius(v) : DEFAULT_RADIUS;
  } catch {
    return DEFAULT_RADIUS;
  }
}

function saveRadiusPref(v: number): void {
  try {
    localStorage.setItem(RADIUS_PREF_KEY, String(clampRadius(v)));
  } catch {
    /* ignore */
  }
}

/** 滑块与数字框同步显示当前半径 */
function updateRadiusUI(): void {
  // 正在输入框里打字时不要回写，否则会打断输入（"15" 会被夹成 "100"）
  if (els.inpRadius && document.activeElement !== els.inpRadius) {
    els.inpRadius.value = String(state.radius);
  }
  if (els.rngRadius) {
    els.rngRadius.value = String(radiusToSlider(state.radius));
    els.rngRadius.setAttribute('aria-valuetext', formatRadius(state.radius));
    const pos = Number(els.rngRadius.value) || 0;
    els.rngRadius.style.setProperty('--fill', `${(pos / SLIDER_STEPS) * 100}%`);
  }
}

/** 拖动滑块时的即时预览：只改半径圆与读数，数据刷新交给防抖后的 refreshRadius */
function previewRadius(r: number): void {
  const next = clampRadius(r);
  state.radius = next;
  updateRadiusUI();
  mapView.setRadius(next);
}

let radiusTimer = 0;
function scheduleRadiusRefresh(): void {
  clearTimeout(radiusTimer);
  radiusTimer = window.setTimeout(() => {
    radiusTimer = 0;
    commitRadius(state.radius);
  }, 320);
}

/** 确定半径：更新状态与偏好，然后重新出结果 */
function commitRadius(r: number): void {
  const next = clampRadius(r);
  previewRadius(next);
  state.radiusPref = next;
  saveRadiusPref(next);
  refreshRadius({ animate: true });
}

/* ---------------- 底图开关 ---------------- */

const BASEMAP_PREF_KEY = 'nearby-bus:basemap-visible';

function loadBasemapPref(): boolean {
  try {
    const v = localStorage.getItem(BASEMAP_PREF_KEY);
    return v === null ? true : v === '1';
  } catch {
    return true;
  }
}

function saveBasemapPref(v: boolean): void {
  try {
    localStorage.setItem(BASEMAP_PREF_KEY, v ? '1' : '0');
  } catch {
    /* ignore */
  }
}

function setBasemapVisible(v: boolean): void {
  state.basemapVisible = !!v;
  mapView.setBasemapVisible(state.basemapVisible);
}

/** 面板按钮与地图右上角按钮保持同一状态 */
function renderBasemapButton(): void {
  const b = els.btnBasemap;
  if (!b) return;
  const on = state.basemapVisible;
  b.setAttribute('aria-pressed', on ? 'true' : 'false');
  b.title = on ? '隐藏底图，只看线路' : '显示底图';
  b.setAttribute('aria-label', b.title);
  b.classList.toggle('is-off', !on);
  b.innerHTML = on ? BASEMAP_ICONS.on : BASEMAP_ICONS.off;
}

/* ---------------- 线路号标注开关 ---------------- */

const LABELS_PREF_KEY = 'nearby-bus:labels';

function loadLabelsPref(): boolean {
  try {
    const v = localStorage.getItem(LABELS_PREF_KEY);
    return v === null ? true : v === '1';
  } catch {
    return true;
  }
}

function saveLabelsPref(v: boolean): void {
  try {
    localStorage.setItem(LABELS_PREF_KEY, v ? '1' : '0');
  } catch {
    /* ignore */
  }
}

function renderLabelsButton(): void {
  const b = els.btnLabels;
  if (!b) return;
  const on = state.lineLabels;
  b.setAttribute('aria-pressed', on ? 'true' : 'false');
  b.title = on ? '隐藏线路号标注' : '显示线路号标注';
  b.setAttribute('aria-label', b.title);
  b.classList.toggle('is-off', !on);
}

/* ---------------- 状态 ---------------- */

const state: AppState = {
  // 唯一事实来源：初始查询点（含半径）+ 多级选择栈。
  // 地图上显示哪些区域/线路全部由这两者纯推导出来（见 reconcile / deriveAnchors）。
  origin: { lat: 25.0365, lon: 102.713, radius: DEFAULT_RADIUS },
  center: { lat: 25.0365, lon: 102.713 }, // 当前生效区域圆心（由 origin + 最深锚点派生）
  radius: DEFAULT_RADIUS,
  radiusPref: DEFAULT_RADIUS, // 记住的半径（下次进入沿用）
  areaStore: new Map(), // 区域结果池
  models: [], // 当前地图上显示的区域模型（推导结果，不手工增删）
  appliedModels: null, // 上次推给 mapView 的模型列表，用于跳过重复重建
  viewScene: null, // 上次应用到地图视角的 {lat, lon, radius}
  model: null, // 最新一片区域的模型（面板列表用）
  lineByKey: new Map(),
  stopByKey: new Map(), // 最新一片区域半径内的站点
  stopInfoByKey: new Map(), // 所有当前显示区域的站点索引（含沿途站）
  source: null,
  loading: null,
  error: null,
  hint: '',
  selectedLine: null, // 栈里最后一个「线路」层（兼容旧字段）
  selectedStop: null, // 栈里最后一个「站点」层
  selStack: [], // 多级选择栈
  tab: 'lines',
  pickMode: false,
  locating: false,
  basemapVisible: true, // 底图是否显示（只画线网时可关掉，避免底图干扰）
  lineLabels: true, // 是否显示线路号标注（默认开启，可记忆）
  reachSteps: 0, // N 站可达（默认关闭）
  theme: 'night', // 当前生效的主题：白天 / 夜间
  themeMode: 'auto', // 用户选择的模式：自动 / 白天 / 夜间
  alongStopByKey: new Map(), // 沿途站点索引（含半径外的）
  lineColors: new Map(), // 线路 key → 颜色（跨区域保持同色）
};

let loadSeq = 0; // 区域加载序号（取消 / 切换选择时递增，旧结果回来会被丢弃）
let loadingKey: string | null = null; // 正在加载的区域键

/* ---------------- 昼夜主题 ---------------- */

// 主题控制器：自动模式按本地时间切换昼夜，手动模式固定一种。
// 必须在建地图之前创建——地图创建时会读 <html data-theme> 决定用哪套底图。
// 地址栏 hash 同步的开关与上次写入值：主题 / 地图初始化回调里也可能触发 syncShareHash，所以先声明。
let hashSyncEnabled = false;
let lastShareHash = '';
// 地址栏自动同步的 hash 记在 sessionStorage：同一标签页刷新时据此识别「这是自己写的状态」，
// 不把它当成别人分享来的视角（否则刷新后会跳过自动定位、也不沿用记住的半径）。
// 从分享链接还原的标签页则反过来：始终以地址栏 hash 为准，刷新后仍是分享的视角。
let hashRestoredFromLink = false;
const AUTO_HASH_KEY = 'nearby-bus:auto-hash';

function isOwnAutoHash(): boolean {
  try {
    const raw = location.hash || '';
    return !!raw && sessionStorage.getItem(AUTO_HASH_KEY) === raw;
  } catch {
    return false;
  }
}

const THEME_MODE_LABEL: Record<ThemeMode, string> = {
  auto: '自动（按本地时间）',
  day: '白天',
  night: '夜间',
};

const themeController = createThemeController({
  onChange: (resolved, mode) => {
    state.theme = resolved;
    state.themeMode = mode;
    renderThemeButton();
    // 列表里的线路色块跟地图上的颜色保持一致，主题换了要重画
    renderList();
    syncShareHash();
  },
});

function renderThemeButton(): void {
  const b = els.btnTheme;
  if (!b) return;
  const mode = state.themeMode;
  const resolved = state.theme;
  const label =
    mode === 'auto'
      ? `主题：自动 · 当前${resolved === 'day' ? '白天' : '夜间'}`
      : `主题：${THEME_MODE_LABEL[mode]}`;
  b.title = label;
  b.setAttribute('aria-label', label);
  b.dataset.mode = mode;
  b.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${
    ICONS[mode === 'auto' ? 'half' : resolved === 'day' ? 'sun' : 'moon']
  }</svg>`;
}

/** 线路在当前主题下的显示色：白天浅底图上压暗一点才看得清 */
function displayColor(line: Line): string {
  return adaptColorForTheme(line.color, state.theme);
}

/* ---------------- 地图 ---------------- */

const mapView: MapViewAPI = createMapView(els.map, {
  onLineClick: (key) => {
    selectLine(key);
    // 移动端在地图上点线路后自动收起面板，直接看高亮线路
    if (state.selStack.length && isMobileSheet()) setSheetCollapsed(true, { persist: false });
  },
  onStopClick: (key) => {
    // 半径内 / 沿途站统一走 selectStop：是否跳到新区域由「初始点 + 选择栈」纯推导决定
    if (!state.stopByKey.has(key) && !state.stopInfoByKey.has(key) && !state.alongStopByKey.has(key)) return;
    selectStop(key);
    if (state.selectedStop && isMobileSheet()) setSheetCollapsed(true, { persist: false });
  },
  onBlankClick: () => clearSelection(),
  onHover: (hit) => handleHover(hit),
  onBasemapChange: (visible) => {
    // 地图上的按钮被点了：同步面板按钮状态并记住选择
    state.basemapVisible = visible;
    saveBasemapPref(visible);
    renderBasemapButton();
    syncShareHash();
  },
  onPick: ({ lat, lon }) => {
    setPickMode(false, { keepSheet: true });
    restartAt({ lat, lon }, { animate: true });
  },
});
// 调试句柄：控制台可用 __nearbyBus.mapView / __nearbyBus.state 检查状态
window.__nearbyBus = { mapView, theme: themeController, get state() { return state; } };

function hideTip(): void {
  els.tip.hidden = true;
}

function placeTip(e: { point?: { x: number; y: number }; clientX?: number; clientY?: number }): void {
  els.tip.hidden = false;
  const pad = 14;
  const tw = els.tip.offsetWidth;
  const th = els.tip.offsetHeight;
  const cx = e.point?.x ?? e.clientX ?? 0;
  const cy = e.point?.y ?? e.clientY ?? 0;
  let x = cx + pad;
  let y = cy + pad;
  if (x + tw > window.innerWidth - 8) x = cx - tw - pad;
  if (y + th > window.innerHeight - 8) y = cy - th - pad;
  els.tip.style.left = `${Math.max(8, x)}px`;
  els.tip.style.top = `${Math.max(8, y)}px`;
}

let hoverInfo: { id: string; type: 'line' | 'stop'; key: string } | null = null;

function handleHover(hit: HoverHit | null): void {
  if (!hit || state.pickMode || state.loading) {
    if (hoverInfo) {
      hoverInfo = null;
      hideTip();
    }
    return;
  }
  const id = `${hit.type}:${hit.key}`;
  if (!hoverInfo || hoverInfo.id !== id) {
    if (hit.type === 'stop') {
      const inside = state.stopByKey.get(hit.key);
      const stop = state.stopInfoByKey.get(hit.key) || inside || state.alongStopByKey.get(hit.key);
      if (!stop) {
        hideTip();
        hoverInfo = null;
        return;
      }
      els.tip.className = 'tip stop-tip';
      els.tip.replaceChildren(
        h('span', { class: 'tip-dot' }),
        h(
          'div',
          { class: 'tip-main' },
          h('b', {}, stop.name || '未命名站点'),
          h(
            'small',
            {},
            stop.inRadius
              ? `${stop.dist} m · 经过 ${stop.lines?.length ?? 0} 条线路`
              : `范围外 ${(stop.dist / 1000).toFixed(1)} km · 点一下跳过去按当前半径重搜`,
          ),
        ),
      );
    } else {
      const line = state.lineByKey.get(hit.key) || mapView.getLine(hit.key);
      if (!line) {
        hideTip();
        hoverInfo = null;
        return;
      }
      const sub = `${lineSubtitle(line)}${line.displayStopKeys.length ? ` · 半径内 ${line.displayStopKeys.length} 站` : ''}`;
      els.tip.className = 'tip';
      els.tip.replaceChildren(
        h('span', { class: 'tip-dot', style: { background: displayColor(line) } }),
        h('div', { class: 'tip-main' }, h('b', {}, line.title), h('small', {}, sub)),
      );
    }
    hoverInfo = { id, type: hit.type, key: hit.key };
  }
  placeTip({ point: hit.point });
}

function resetHover(): void {
  hoverInfo = null;
  hideTip();
}

/* ---------------- 数据加载 ---------------- */

function getDemo(): DemoData | null {
  const d = window.__NEARBY_BUS_DEMO__;
  return d && d.raw && d.meta ? d : null;
}

function demoCovers(lat: number, lon: number, radius: number): boolean {
  const d = getDemo();
  return (
    !!d &&
    Math.abs(d.meta.lat - lat) < 1e-4 &&
    Math.abs(d.meta.lon - lon) < 1e-4 &&
    radius <= d.meta.radius
  );
}

function isOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

/** 取消进行中的区域加载（切换选择 / 换初始点 / 点取消时调用） */
function abortLive(): void {
  loadSeq++;
  loadingKey = null;
  if (!state.loading) return;
  const l = state.loading;
  state.loading = null;
  clearInterval(l.tickTimer);
  l.controller.abort();
}

/** 把 raw 数据按某个区域圆心/半径构建成可显示模型（附带配色与偏移） */
function makeRecord(
  anchor: { key: string; center: LatLon; radius: number },
  raw: RawData,
  source: SourceInfo,
  { lockColors = true, partial = false }: { lockColors?: boolean; partial?: boolean } = {},
): AreaRecord {
  const model = buildModel(raw, {
    lat: anchor.center.lat,
    lon: anchor.center.lon,
    radius: anchor.radius,
  });
  const conflicts = buildConflictGraph(model.lines);
  const colors = assignColors(
    model.lines.map((l) => l.key),
    conflicts,
  );
  const stopByKey = new Map(model.stops.map((s) => [s.key, s]));
  for (const line of model.lines) {
    // 同一条线路在多个区域出现时保持同一个颜色
    line.color = state.lineColors.get(line.key) || colors.get(line.key) || '#64748b';
    if (lockColors) state.lineColors.set(line.key, line.color);
    // 同名的双向站台只算一个“站”用于列表展示与计数（地图上仍画全部站台）
    const seen = new Set<string>();
    const keys: string[] = [];
    for (const k of line.stopKeys) {
      const name = stopByKey.get(k)?.name ?? k;
      if (seen.has(name)) continue;
      seen.add(name);
      keys.push(k);
    }
    line.displayStopKeys = keys;
  }
  assignOffsets(model.lines, anchor.center);
  return { key: anchor.key, center: { ...anchor.center }, radius: anchor.radius, raw, source, model, partial };
}

function anchorFor(center: LatLon, radius: number): { key: string; center: LatLon; radius: number } {
  const c = { lat: center.lat, lon: center.lon };
  return { key: areaKey(c, radius), center: c, radius };
}

/** 内置示例 / 已缓存的区域数据：直接写入区域结果池（纯数据，不碰地图） */
function seedRecord(center: LatLon, radius: number, raw: RawData, source: SourceInfo): AreaRecord {
  const anchor = anchorFor(center, radius);
  const rec = makeRecord(anchor, raw, source);
  state.areaStore.set(anchor.key, rec);
  return rec;
}

function seedCityRecord(
  center: LatLon,
  radius: number,
  city: { id: string; label: string },
  record: CityCacheEntry,
): AreaRecord {
  const source: SourceInfo = {
    kind: 'city',
    label: city.label,
    cityId: city.id,
    summary: record.res.summary ?? null,
    mirror: record.res.mirror,
    elapsedMs: record.res.elapsedMs,
    osmTimestamp: record.res.osmTimestamp,
    capturedAt: record.t,
  };
  return seedRecord(center, radius, record.res.data, source);
}

function demoSource(d: DemoData): SourceInfo {
  return {
    kind: 'demo',
    label: d.meta.label,
    mirror: d.meta.mirror,
    osmTimestamp: d.meta.osmTimestamp,
    capturedAt: d.meta.capturedAt,
  };
}

const pointCacheKey = (lat: number, lon: number, radius: number) =>
  `q:${lat.toFixed(5)},${lon.toFixed(5)},${radius}`;

/**
 * 加载一个推导出来的区域（初始点 / 某个选中站点）。
 * 只负责往 areaStore 写结果；地图显示什么始终由 reconcile 从 areaStore 推导。
 */
async function loadArea(
  anchor: { key: string; center: LatLon; radius: number } | null | undefined,
  { force = false } = {},
): Promise<void> {
  if (!anchor) return;
  if (loadingKey === anchor.key && !force) return;
  abortLive();
  const seq = loadSeq;
  loadingKey = anchor.key;

  const center = anchor.center;
  const radius = anchor.radius;
  const key = anchor.key;
  const cacheKey = pointCacheKey(center.lat, center.lon, radius);
  const city = findCity(center.lat, center.lon);

  // 1) 本机已有数据：城市缓存 / 内置示例 / 按点缓存 —— 零请求
  if (!force) {
    if (city) {
      const rec = await cityGet(city.id);
      if (seq !== loadSeq) return;
      if (rec) {
        seedCityRecord(center, radius, city, rec);
        loadingKey = null;
        reconcile();
        return;
      }
    }
    if (demoCovers(center.lat, center.lon, radius)) {
      const d = getDemo();
      if (d) {
        seedRecord(center, radius, d.raw, demoSource(d));
        loadingKey = null;
        reconcile();
        return;
      }
    }
    const hit = await cacheGet<PointCacheEntry>(cacheKey, CACHE_TTL_MS);
    if (seq !== loadSeq) return;
    if (hit?.res?.data) {
      const cachedAmap = hit.res.source === 'amap';
      // 旧版本在 OSM 无数据的城市缓存过「空结果」：配置了高德时跳过这份缓存，重新按高德查
      const cachedEmptyOsm =
        !cachedAmap &&
        summarizeRaw(hit.res.data).lineCount === 0 &&
        hasAmapKey() &&
        amapCovers(center.lat, center.lon);
      if (!cachedEmptyOsm) {
        seedRecord(center, radius, hit.res.data, cachedAmap
          ? {
              kind: 'amap',
              label: hit.res.cityName || '高德地图',
              cityName: hit.res.cityName,
              mirror: hit.res.mirror || '高德地图',
              elapsedMs: hit.res.elapsedMs,
              capturedAt: hit.t,
              cached: true,
            }
          : {
              kind: 'cache',
              mirror: hit.res.mirror,
              elapsedMs: hit.res.elapsedMs,
              osmTimestamp: hit.res.osmTimestamp,
              capturedAt: hit.t,
            });
        loadingKey = null;
        reconcile();
        return;
      }
    }
  }
  if (seq !== loadSeq) return;

  // 本机没有可用数据又处于离线：立刻说明，不白等 Overpass / 高德超时
  if (isOffline()) {
    loadingKey = null;
    state.error = {
      kind: city ? 'city' : 'point',
      offline: true,
      message: city
        ? `${city.label} 的全市公交数据还没有下载到本机。联网后再试，或先看内置示例。`
        : '这个区域的公交数据还没有缓存到本机。联网后再试，或先看内置示例。',
    };
    renderAll();
    return;
  }

  // 2) 实时查询：城市范围用全市查询，否则按点查询
  const loading = startLoading(city ? 'city' : 'point', city?.id ?? null, key);
  renderAll();

  try {
    let data: RawData;
    let source: SourceInfo;
    if (city) {
      const res = await queryCityOverpass({
        city,
        signal: loading.controller.signal,
        onProgress: (p) => {
          if (seq !== loadSeq) return;
          loading.mirror = p.mirror;
          loading.attempt = p.attempt;
          renderNotice();
        },
      });
      if (seq !== loadSeq) return;
      endLoading(loading);
      const osmTimestamp = res.data?.osm3s?.timestamp_osm_base ?? null;
      // 压缩后再写入本机：全城数据里几何占大头，紧凑格式约省 55–60% 存储
      data = compactRaw(res.data);
      const value: CityCacheValue = {
        res: {
          data,
          summary: summarizeRaw(data),
          mirror: res.mirror,
          elapsedMs: res.elapsedMs,
          osmTimestamp,
        },
      };
      const stored = await citySet(city.id, value);
      if (seq !== loadSeq) return;
      if (!stored) toast('浏览器存储写入失败：本次数据只在当前页面有效', 'error', 5200);
      source = {
        kind: 'city',
        label: city.label,
        cityId: city.id,
        summary: value.res.summary,
        mirror: res.mirror,
        elapsedMs: res.elapsedMs,
        osmTimestamp,
        capturedAt: Date.now(),
      };
    } else {
      // 先查 OSM（Overpass）：若一条线路都没有（中小城市 OSM 往往只标了站台甚至完全没标），
      // 或 Overpass 本身查询失败，且配置了高德 key，则回退到高德地图。
      let osmData: RawData | null = null;
      let osmSource: SourceInfo | null = null;
      let osmError: unknown = null;
      const amapReady = hasAmapKey() && amapCovers(center.lat, center.lon);
      // 配置了高德时给 Overpass 一个短期限：公共镜像经常 502 / 卡住，别让用户干等一两分钟
      const osmCtrl = new AbortController();
      let osmTimedOut = false;
      const onOuterAbort = () => osmCtrl.abort();
      loading.controller.signal.addEventListener('abort', onOuterAbort, { once: true });
      const osmTimer = amapReady
        ? window.setTimeout(() => {
            osmTimedOut = true;
            osmCtrl.abort();
          }, 10_000)
        : 0;
      try {
        const res = await queryOverpass({
          lat: center.lat,
          lon: center.lon,
          radius,
          signal: osmCtrl.signal,
          onProgress: (p) => {
            if (seq !== loadSeq || osmCtrl.signal.aborted) return;
            loading.mirror = p.mirror;
            loading.attempt = p.attempt;
            renderNotice();
          },
        });
        if (seq !== loadSeq) return;
        const osmTimestamp = res.data?.osm3s?.timestamp_osm_base ?? null;
        osmData = compactRaw(res.data);
        osmSource = { kind: 'live', mirror: res.mirror, elapsedMs: res.elapsedMs, osmTimestamp };
      } catch (err) {
        if (seq !== loadSeq) return;
        if (loading.controller.signal.aborted) throw err;
        if (err instanceof Error && err.name === 'AbortError' && !osmTimedOut) throw err;
        osmError = osmTimedOut ? new Error('OSM（Overpass）10 秒内没有返回结果') : err;
      } finally {
        window.clearTimeout(osmTimer);
        loading.controller.signal.removeEventListener('abort', onOuterAbort);
      }
      const osmSummary = osmData ? summarizeRaw(osmData) : null;
      const tryAmap = amapReady && (!osmSummary || osmSummary.lineCount === 0);
      if (tryAmap) {
        loading.provider = 'amap';
        loading.mirror = null;
        loading.attempt = 0;
        renderNotice();
        try {
          const res = await queryAmapRaw({
            lat: center.lat,
            lon: center.lon,
            radius,
            signal: loading.controller.signal,
            force,
            onProgress: (p) => {
              if (seq !== loadSeq) return;
              loading.provider = 'amap';
              loading.mirror = p.text;
              loading.attempt = p.attempt ?? 1;
              renderNotice();
            },
            // 渐进上屏：站点先显示，之后每拿到一条线路就合并重绘，不等 30 多条串行查完
            onPartial: (partialRaw, info) => {
              if (seq !== loadSeq) return;
              const partialSource: SourceInfo = {
                kind: 'amap',
                label: info.cityName || '高德地图',
                cityName: info.cityName,
                mirror: '高德地图',
                capturedAt: Date.now(),
              };
              // 渐进帧不锁线路颜色：最终结果会按完整线路集合重新配色
              state.areaStore.set(
                key,
                makeRecord(anchor, partialRaw, partialSource, { lockColors: false, partial: true }),
              );
              reconcile();
            },
          });
          if (seq !== loadSeq) return;
          data = compactRaw(res.raw);
          cacheSet(cacheKey, {
            res: {
              data,
              source: 'amap',
              cityName: res.cityName,
              mirror: '高德地图',
              elapsedMs: res.elapsedMs,
              osmTimestamp: null,
            },
          });
          source = {
            kind: 'amap',
            label: res.cityName || '高德地图',
            cityName: res.cityName,
            mirror: '高德地图',
            elapsedMs: res.elapsedMs,
            capturedAt: Date.now(),
          };
        } catch (amapErr) {
          if (seq !== loadSeq) return;
          if (amapErr instanceof Error && amapErr.name === 'AbortError') throw amapErr;
          if (osmError) console.warn('[amap] 高德回退也失败，OSM 原错误：', osmError);
          throw amapErr;
        }
      } else if (osmData && osmSource) {
        data = osmData;
        source = osmSource;
        cacheSet(cacheKey, {
          res: {
            data,
            mirror: osmSource.mirror ?? null,
            elapsedMs: osmSource.elapsedMs,
            osmTimestamp: osmSource.osmTimestamp ?? null,
          },
        });
      } else {
        throw osmError ?? new Error('OpenStreetMap 查询失败');
      }
    }
    if (seq !== loadSeq) return;
    endLoading(loading);
    state.areaStore.set(key, makeRecord(anchor, data, source));
    loadingKey = null;
    reconcile();
  } catch (err) {
    if (seq !== loadSeq) return;
    endLoading(loading);
    loadingKey = null;
    if (err instanceof Error && err.name === 'AbortError') {
      renderAll();
      return;
    }
    state.error = {
      message: (err instanceof Error ? err.message : String(err)) || String(err),
      kind: city ? 'city' : 'point',
    };
    renderAll();
  }
}

function loadDemo({ initial = false } = {}): boolean {
  const d = getDemo();
  if (!d) return false;
  abortLive();
  state.error = null;
  state.hint = '';
  state.selStack = [];
  state.reachSteps = 0;
  state.tab = 'lines';
  state.origin = { lat: d.meta.lat, lon: d.meta.lon, radius: state.radius };
  state.center = { lat: d.meta.lat, lon: d.meta.lon };
  state.areaStore.clear();
  state.viewScene = null;
  state.appliedModels = null;
  seedRecord(state.origin, state.radius, d.raw, demoSource(d));
  reconcile({ animate: !initial, keepZoom: false });
  return true;
}

function endLoading(loading: LoadingState): void {
  if (state.loading === loading) state.loading = null;
  clearInterval(loading.tickTimer);
}

function startLoading(
  kind: 'city' | 'point',
  cityId: string | null = null,
  areaKeyValue: string | null = null,
): LoadingState {
  const controller = new AbortController();
  const loading: LoadingState = {
    kind,
    cityId,
    areaKey: areaKeyValue,
    controller,
    startedAt: performance.now(),
    mirror: null,
    attempt: 0,
    tickTimer: 0,
    provider: 'osm',
  };
  state.loading = loading;
  loading.tickTimer = setInterval(() => {
    if (state.loading === loading) renderNotice();
  }, 700);
  return loading;
}

/* ---------------- 唯一事实来源 → 派生视图 ----------------
 *
 * 输入只有 state.origin 与 state.selStack。
 * 每次变化都调用 reconcile()：
 *   deriveAnchors(origin, stack) → 需要哪些区域
 *   areaStore 里已有的区域 → 需要显示哪些模型
 *   mapView.setModels(完整列表) → 地图按列表重建（列表变短，旧区域线路自然消失）
 * 不对“上一次计算结果”做追加 / 删除，也不保存选择之外的隐藏状态。
 */

function sameModelList(a: Model[] | null, b: Model[] | null): boolean {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function findStopInfo(key: string): StopInfo | null {
  return state.stopInfoByKey.get(key) || state.stopByKey.get(key) || state.alongStopByKey.get(key) || null;
}

function syncDerived(models: Model[], records: AreaRecord[]): void {
  state.models = models;
  const last = models[models.length - 1] || null;
  state.model = last;
  state.source = records.length ? records[records.length - 1].source : null;

  const lineByKey = new Map<string, Line>();
  for (const rec of state.areaStore.values()) {
    for (const l of rec.model?.lines || []) {
      if (!lineByKey.has(l.key)) lineByKey.set(l.key, l);
    }
  }
  for (const m of models) for (const l of m.lines) lineByKey.set(l.key, l);
  state.lineByKey = lineByKey;

  state.stopByKey = new Map((last?.stops || []).map((s) => [s.key, s]));

  const info = new Map<string, StopInfo>();
  const along = new Map<string, StopInfo>();
  for (const m of models) {
    for (const s of m.stops) info.set(s.key, s);
    for (const l of m.lines) {
      for (const d of l.dirs) {
        for (const st of d.allStops || []) {
          if (!along.has(st.key)) along.set(st.key, { ...st, lineKey: l.key });
        }
      }
    }
  }
  for (const [k, v] of along) if (!info.has(k)) info.set(k, v);
  state.alongStopByKey = along;
  state.stopInfoByKey = info;
}

function selectionData(): { lines: string[]; stops: string[]; cand: string[] } {
  const lines = selLines();
  const stops = selStops();
  const top = selTop();
  let cand: string[] = [];
  if (top?.kind === 'stop') {
    const st = findStopInfo(top.key);
    cand = st?.lines || [];
  }
  return { lines, stops, cand };
}

/**
 * 把「初始点 + 选择栈」同步成地图 / 列表 / 视角。
 * 所有状态变化（选线路、选站、切层级、改半径、换位置、加载完成）都只调用它。
 */
function reconcile({
  animate = true,
  keepZoom = false,
  force = false,
}: { animate?: boolean; keepZoom?: boolean; force?: boolean } = {}): void {
  state.error = null;
  state.hint = '';
  const anchors = deriveAnchors(state.origin, state.selStack);
  const activeKeys = new Set(anchors.map((a) => a.key));

  // 正在加载的区域已不在推导结果里（被替换 / 清掉了）：取消它
  if (loadingKey && !activeKeys.has(loadingKey)) abortLive();

  const records: AreaRecord[] = [];
  for (const a of anchors) {
    const rec = state.areaStore.get(a.key);
    if (rec) records.push(rec);
  }
  const models = records.map((r) => r.model);

  syncDerived(models, records);

  const active = anchors[anchors.length - 1];
  if (active) state.center = { lat: active.center.lat, lon: active.center.lon };
  syncSelFields();

  if (!sameModelList(state.appliedModels, models)) {
    state.appliedModels = models.slice();
    mapView.setModels(models);
  }

  if (active) {
    const scene: Scene = { lat: active.center.lat, lon: active.center.lon, radius: state.radius };
    const prev = state.viewScene;
    const changed =
      !prev ||
      prev.lat !== scene.lat ||
      prev.lon !== scene.lon ||
      prev.radius !== scene.radius;
    if (changed) {
      mapView.setScene(scene, { animate, keepZoom: !!keepZoom && !!prev });
      state.viewScene = scene;
    }
  }

  const sd = selectionData();
  mapView.setSelection({ lineKeys: sd.lines, stopKeys: sd.stops });
  mapView.setCandidates(sd.cand);

  // N 站可达：从最后一个选中的站点出发，沿当前显示模型的站序 BFS
  let reachItems: Array<{ key: string; steps: number }> = [];
  if (state.reachSteps > 0 && sd.stops.length) {
    const fromStop = sd.stops[sd.stops.length - 1];
    const reachLines = new Map<string, Line>();
    for (const m of models) for (const l of m.lines) if (!reachLines.has(l.key)) reachLines.set(l.key, l);
    const stepMap = computeReach([...reachLines.values()], fromStop, state.reachSteps);
    for (const [key, steps] of stepMap) {
      if (key !== fromStop && steps > 0) reachItems.push({ key, steps });
    }
  }
  mapView.setReach(reachItems);

  // 还没有记录、或只有高德渐进结果的区域都算缺失，需要（继续）加载
  const missing = anchors.filter((a) => {
    const rec = state.areaStore.get(a.key);
    return !rec || !!rec.partial;
  });
  if (missing.length && !loadingKey) {
    loadArea(missing[missing.length - 1], { force });
  }

  syncShareHash();
  renderAll();
}

/** 换初始点 / 改半径：清空选择与当前区域结果池，从新的初始点重新推导 */
function restartAt(center: LatLon, { animate = true, force = false } = {}): void {
  abortLive();
  state.error = null;
  state.hint = '';
  state.origin = { lat: center.lat, lon: center.lon, radius: state.radius };
  state.center = { lat: center.lat, lon: center.lon };
  state.selStack = [];
  state.reachSteps = 0;
  state.areaStore.clear();
  state.viewScene = null;
  state.appliedModels = null;
  reconcile({ animate, keepZoom: false, force });
}

/** 半径变化后以当前生效中心重新出结果（城市缓存/示例/按点缓存优先，均无则实时查询） */
function refreshRadius({ animate = true } = {}): void {
  return restartAt(state.center, { animate });
}

/** 重试当前失败的区域；没有缺失区域时按刷新处理 */
function retryQuery(): void {
  const anchors = deriveAnchors(state.origin, state.selStack);
  const missing = anchors.filter((a) => !state.areaStore.has(a.key));
  if (!missing.length) return restartAt(state.center, { force: true });
  loadArea(missing[missing.length - 1], { force: true });
}

/** 统一查询入口：force=true 忽略缓存 / 重新下载（页脚「更新数据」） */
function runQuery({ force = false } = {}): void {
  if (force) return restartAt(state.center, { animate: true, force: true });
  return reconcile({ animate: true, keepZoom: false });
}

/* ---------------- 选择 / 交互 ---------------- */

function scrollRowIntoView(selector: string): void {
  requestAnimationFrame(() => {
    try {
      els.list.querySelector(selector)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    } catch {
      /* ignore */
    }
  });
}

const sel = (key: string) =>
  (window as { CSS?: typeof CSS }).CSS?.escape ? CSS.escape(key) : String(key).replace(/"/g, '\\"');

/* ---------------- 多级选择栈 ----------------
 *
 * 层级规则：线路 → 这条线的站点 → 经过该站的线路 → 这条线的站点 → …
 * 栈本身只是「初始点之后用户选过什么」的记录；
 * 选新条目时替换同层并清掉更深层，地图区域再由 deriveAnchors 从栈重新推导。
 */

const selectionLookup: SelectionLookup = {
  getLine: (key) => mapView.getLine(key) || state.lineByKey.get(key) || null,
  getStop: (key) => findStopInfo(key),
};

const selLines = (): string[] =>
  state.selStack.filter((s) => s.kind === 'line').map((s) => s.key);
const selStops = (): string[] =>
  state.selStack.filter((s) => s.kind === 'stop').map((s) => s.key);
const selTop = (): SelectionItem | null => state.selStack[state.selStack.length - 1] || null;

function syncSelFields(): void {
  const lines = selLines();
  const stops = selStops();
  state.selectedLine = lines.length ? lines[lines.length - 1] : null;
  state.selectedStop = stops.length ? stops[stops.length - 1] : null;
}

/** 选中之后统一处理：重算派生视图（地图 / 列表 / 视角）→ 滚动到最新那行 */
function afterSelect(): void {
  reconcile({ animate: true, keepZoom: true });
  const top = selTop();
  if (top?.kind === 'line') scrollRowIntoView(`[data-line="${sel(top.key)}"]`);
  else if (top?.kind === 'stop') scrollRowIntoView(`[data-stop="${sel(top.key)}"]`);
}

/** 切换「N 站可达」高亮档位（再点一次同一档关闭）；不移动地图视角 */
function toggleReach(n: number): void {
  state.reachSteps = state.reachSteps === n ? 0 : n;
  reconcile({ animate: false, keepZoom: true });
}

/**
 * 选中一条线路：已经选过就切回那一层（更深清掉），
 * 否则按层级规则放进该在的那一层并清掉更深的层。
 */
function selectLine(key: string): void {
  if (!state.model || state.loading) return;
  state.selStack = placeSelection(state.selStack, { kind: 'line', key }, selectionLookup);
  state.tab = 'lines';
  afterSelect();
}

/**
 * 选中一个站点：站点坐标随条目记下；如果它落在当前生效范围之外，
 * reconcile 推导出新的锚点区域并加载，加载完成自动成为当前区域。
 */
function selectStop(key: string): void {
  if (!state.model || state.loading) return;
  const st = findStopInfo(key);
  if (!st) return;
  const item: SelectionItem = { kind: 'stop', key, lat: st.lat, lon: st.lon };
  const before = deriveAnchors(state.origin, state.selStack);
  state.selStack = placeSelection(state.selStack, item, selectionLookup);
  state.tab = 'stops';
  const after = deriveAnchors(state.origin, state.selStack);
  if (after.length > before.length) {
    toast(
      `正在按当前半径（${formatRadius(state.radius)}）搜索「${st.name || '该站'}」附近的线路…`,
    );
  }
  afterSelect();
}

function clearSelection(): void {
  if (!state.selStack.length) return;
  state.selStack = [];
  state.reachSteps = 0;
  afterSelect();
}

/* ---------------- 沿途站点：选中后自动决定是否跳过去重搜 ---------------- */

function onAlongStopClick(st: { key: string } | null | undefined): void {
  if (!st) return;
  selectStop(st.key);
}

/** 把地图缩放到这条线路已绘出的站点（含半径外的），方便在图上点选 */
function fitLineStops(line: Line): void {
  const pts: Array<{ lon: number; lat: number }> = [];
  for (const d of line.dirs) {
    for (const st of d.allStops || []) {
      if (st.drawn === false) continue;
      pts.push(st);
    }
  }
  if (!pts.length) return;
  mapView.fitPoints(pts);
  toast('地图已缩放到这条线路的站点，点小圆点可以跳过去重搜');
}

function setPickMode(on: boolean, { keepSheet = false } = {}): void {
  const was = state.pickMode;
  state.pickMode = !!on;
  mapView.setPickMode(state.pickMode);
  els.btnPick.setAttribute('aria-pressed', state.pickMode ? 'true' : 'false');
  const span = els.btnPick.querySelector('span');
  if (span) span.textContent = state.pickMode ? '点击地图…' : '地图选点';
  if (state.pickMode) {
    toast('点击地图任意位置，查询该点半径内的公交线网（Esc 取消）');
    // 选点时要能点到整张地图：移动端先收起底部面板
    if (isMobileSheet() && !sheetCollapsed) {
      pickCollapsedSheet = true;
      setSheetCollapsed(true, { persist: false });
    }
  } else if (was) {
    if (pickCollapsedSheet && !keepSheet && isMobileSheet()) {
      setSheetCollapsed(false, { persist: false });
      requestAnimationFrame(refitForSheet);
    }
    pickCollapsedSheet = false;
  }
}

let toastTimer = 0;
function toast(msg: string, kind: 'info' | 'error' = 'info', ms = 3600): void {
  clearTimeout(toastTimer);
  els.toast.textContent = msg;
  els.toast.className = `toast${kind === 'error' ? ' error' : ''}`;
  els.toast.hidden = false;
  toastTimer = window.setTimeout(() => {
    els.toast.hidden = true;
  }, ms);
}

/* ---------------- 更新数据：二次确认 ---------------- */

// 更新全市数据要下载十几 MB，误触一次能把界面卡住几十秒，
// 所以按钮挪到页脚，并要求「点一次进入待确认，再点一次才真的执行」。
const REFRESH_CONFIRM_MS = 4000;
let refreshArmed = false;
let refreshTimer = 0;

function setRefreshArmed(on: boolean): void {
  refreshArmed = !!on;
  clearTimeout(refreshTimer);
  refreshTimer = 0;
  const b = els.btnRefresh;
  if (!b) return;
  b.classList.toggle('is-armed', refreshArmed);
  b.setAttribute('aria-pressed', refreshArmed ? 'true' : 'false');
  const label = b.querySelector('#btn-refresh-label');
  if (label) label.textContent = refreshArmed ? '确认更新？' : '更新数据';
  if (refreshArmed) {
    refreshTimer = window.setTimeout(() => setRefreshArmed(false), REFRESH_CONFIRM_MS);
  }
}

/**
 * 定位：返回 Promise<boolean>（是否拿到位置）
 * silent=true 用于启动时自动定位——不弹提示框式 toast，失败时才给一句说明。
 */
function locateMe({ silent = false } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    if (!navigator.geolocation) {
      if (!silent) toast('当前浏览器不支持定位，请用「地图选点」。', 'error');
      resolve(false);
      return;
    }
    if (state.locating) {
      resolve(false);
      return;
    }
    state.locating = true;
    els.btnLocate.disabled = true;
    els.btnLocate.classList.add('is-busy');
    if (!silent) toast('正在获取定位…');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        state.locating = false;
        els.btnLocate.disabled = false;
        els.btnLocate.classList.remove('is-busy');
        const { latitude, longitude, accuracy } = pos.coords;
        // 用上次选择的半径（启动时恢复的偏好）
        state.radius = state.radiusPref;
        updateRadiusUI();
        if (accuracy > 1500) {
          toast(
            `定位精度较低（约 ±${Math.round(accuracy / 1000)} km，可能来自网络），结果未必真在你附近`,
            'error',
            5200,
          );
        } else {
          toast(`已定位（约 ±${Math.round(accuracy)} m），正在查询…`);
        }
        restartAt({ lat: latitude, lon: longitude }, { animate: true });
        resolve(true);
      },
      (err) => {
        state.locating = false;
        els.btnLocate.disabled = false;
        els.btnLocate.classList.remove('is-busy');
        const hint: Record<number, string> = {
          1: '定位权限被拒绝：请在地址栏允许位置权限',
          2: '暂时拿不到位置信息',
          3: '定位超时',
        };
        const msg = `${hint[err?.code] || err?.message || '定位失败'}，可以改用「地图选点」。`;
        if (!silent) toast(msg, 'error', 4600);
        else toast(`${msg}（当前显示的是内置示例数据）`, 'info', 5200);
        resolve(false);
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 },
    );
  });
}

/* ---------------- 渲染：统计 / 标签 ---------------- */

function stat(value: number | null | undefined, label: string): HTMLElement {
  return h(
    'div',
    { class: `stat${value ? '' : ' is-zero'}` },
    h('b', {}, value == null ? '—' : String(value)),
    h('span', {}, label),
  );
}

function renderStats(): void {
  const s = state.model?.stats;
  els.stats.replaceChildren(
    stat(s?.stopCount, '半径内站点'),
    stat(s?.lineCount, '线路（合并）'),
    stat(s?.routeCount, '路径（含上下行）'),
  );
}

function renderTabs(): void {
  const counts: Record<'lines' | 'stops', number> = {
    lines: state.model?.lines.length ?? 0,
    stops: state.model?.stops.length ?? 0,
  };
  const tab = (id: 'lines' | 'stops', label: string) =>
    h(
      'button',
      {
        type: 'button',
        role: 'tab',
        'aria-selected': state.tab === id ? 'true' : 'false',
        class: state.tab === id ? 'on' : '',
        onClick: () => {
          if (state.tab === id) return;
          state.tab = id;
          renderTabs();
          renderList();
          els.list.scrollTop = 0;
        },
      },
      label,
      h('span', { class: 'count' }, String(counts[id])),
    );
  els.tabs.replaceChildren(tab('lines', '线路'), tab('stops', '站点'));
}

/* ---------------- 渲染：提示区 ---------------- */

function renderNotice(): void {
  const { loading, error, hint } = state;

  if (loading) {
    const sec = Math.max(0, Math.round((performance.now() - loading.startedAt) / 1000));
    const isCity = loading.kind === 'city';
    const isAmap = loading.provider === 'amap';
    const city = isCity ? findCity(state.center.lat, state.center.lon) : null;
    const title = isAmap
      ? loading.mirror
        ? `正在查询高德地图 · ${loading.mirror}`
        : '正在连接高德地图…'
      : isCity
        ? loading.mirror
          ? `正在下载 ${city?.label || '当前城市'} 全市公交 · 节点 ${loading.mirror}`
          : `正在准备下载 ${city?.label || '当前城市'} 全市公交数据…`
        : loading.mirror
          ? `正在查询 OpenStreetMap · 节点 ${loading.mirror}`
          : '正在连接 Overpass 镜像…';
    const detail = isAmap
      ? `第 ${loading.attempt || 1} 次尝试 · 已等待 ${sec} 秒 · OSM 缺少这一带的线路数据，改用高德地图获取公交站、线路几何与站序；结果会缓存`
      : isCity
        ? `第 ${loading.attempt || 1} 次尝试 · 已等待 ${sec} 秒 · 一次拉取全城站点与线路，体积较大，下载后长期保存在本机`
        : `第 ${loading.attempt || 1} 次尝试 · 已等待 ${sec} 秒 · 公共节点通常需 10–60 秒，结果会缓存 6 小时`;
    els.notice.className = 'notice loading';
    els.notice.replaceChildren(
      h('div', { class: 'spinner', 'aria-hidden': 'true' }),
      h(
        'div',
        { class: 'notice-body' },
        h('b', {}, title),
        h('small', {}, detail),
      ),
      h(
        'button',
        {
          class: 'link-btn',
          type: 'button',
          onClick: () => {
            abortLive();
            state.hint = '已取消这次查询。';
            renderAll();
          },
        },
        '取消',
      ),
    );
    els.notice.hidden = false;
    return;
  }

  if (error) {
    const demo = getDemo();
    const keyIssue =
      !error.offline &&
      amapCovers(state.center.lat, state.center.lon) &&
      (!hasAmapKey() || /高德|key/i.test(error.message));
    els.notice.className = 'notice error';
    els.notice.replaceChildren(
      h('b', {}, error.offline ? '当前处于离线状态' : error.kind === 'city' ? '城市数据下载失败' : '实时查询没有成功'),
      h('p', { title: error.message }, error.message),
      h(
        'div',
        { class: 'notice-actions' },
        h('button', { class: 'btn', type: 'button', onClick: () => retryQuery() }, '重试'),
        keyIssue ? amapConfigButton(hasAmapKey() ? '修改高德 Key' : '配置高德 Key') : null,
        demo
          ? h('button', { class: 'btn', type: 'button', onClick: () => loadDemo() }, '载入内置示例')
          : null,
      ),
    );
    els.notice.hidden = false;
    return;
  }

  if (hint) {
    els.notice.className = 'notice loading';
    els.notice.replaceChildren(
      h(
        'div',
        { class: 'notice-body' },
        h('b', {}, hint),
        h('small', {}, 'Overpass 公共节点有时繁忙，可以重试，或先看内置示例。'),
      ),
      h('button', { class: 'link-btn', type: 'button', onClick: () => retryQuery() }, '重试'),
    );
    els.notice.hidden = false;
    return;
  }

  els.notice.hidden = true;
  els.notice.replaceChildren();
}

/* ---------------- 渲染：列表 ---------------- */

function emptyState({
  art = 'bus',
  title,
  desc,
  action = null,
}: {
  art?: string;
  title: string;
  desc?: string;
  action?: HTMLElement | null;
}): HTMLElement {
  return h(
    'div',
    { class: 'empty' },
    h('div', { class: 'empty-art' }, icon(art)),
    h('strong', {}, title),
    desc ? h('span', {}, desc) : null,
    action,
  );
}

function skeleton(): HTMLElement {
  return h(
    'div',
    { class: 'skeleton', 'aria-hidden': 'true' },
    ...Array.from({ length: 6 }, () => h('div', { class: 'sk-row' })),
  );
}

function lineSubtitle(line: Line): string {
  const dirs = [...new Set(line.dirs.map((d) => d.dir).filter(Boolean))];
  if (!dirs.length) return `${line.dirs.length} 个方向 · 无起终点标注`;
  if (dirs.length === 1) return dirs[0];
  if (dirs.length === 2) {
    const [a, b] = dirs.map((t) => t.split(' → '));
    if (a?.length === 2 && b?.length === 2 && a[0] === b[1] && a[1] === b[0]) {
      return `${a[0]} ⇄ ${a[1]}`;
    }
  }
  return `${dirs.slice(0, 2).join(' · ')} 等 ${dirs.length} 个方向`;
}

/** 当前面板数据是否来自高德回退 */
function isAmapSource(): boolean {
  return state.source?.kind === 'amap';
}

function renderLineDetail(line: Line): HTMLElement {
  const nodes: Array<HTMLElement | null> = [];
  const dirTexts = [...new Set(line.dirs.map((d) => d.dir).filter(Boolean))];
  if (dirTexts.length) {
    nodes.push(
      h(
        'div',
        {},
        h('div', { class: 'detail-label' }, '方向'),
        h('ul', { class: 'detail-dirs' }, dirTexts.map((t) => h('li', {}, t))),
      ),
    );
  }

  // 沿途站点：这条线路全程经过的站（按行驶顺序），含半径之外的
  const dirGroups = line.dirs.filter((d) => d.allStops?.length);
  if (dirGroups.length) {
    nodes.push(
      h(
        'div',
        {},
        h(
          'div',
          { class: 'detail-head' },
          h(
            'div',
            { class: 'detail-label' },
            `沿途站点 · 全程 ${dirGroups[0].allStops.length} 个（按行驶顺序）`,
          ),
          h(
            'button',
            {
              class: 'link-btn',
              type: 'button',
              title: '把地图缩放到这条线路的全部站点',
              onClick: (e: MouseEvent) => {
                e.stopPropagation();
                fitLineStops(line);
              },
            },
            '地图上看全程',
          ),
        ),
        ...dirGroups.map((d, gi) =>
          h(
            'div',
            { class: 'route-stops' },
            dirGroups.length > 1 ? h('div', { class: 'route-stops-head' }, d.dir || `方向 ${gi + 1}`) : null,
            h(
              'div',
              { class: 'chips' },
              d.allStops.slice(0, ALONG_STOP_LIMIT).map((st, i) =>
                h(
                  'button',
                  {
                    type: 'button',
                    class: `stop-chip${st.inRadius ? ' is-near' : ' is-out'}`,
                    dataset: { stop: st.key },
                    title: st.inRadius
                      ? `${st.name || '未命名站点'} · 距中心 ${st.dist} m`
                      : `${st.name || '未命名站点'} · 距中心 ${st.dist} m · 点一下跳过去按当前半径重搜`,
                    onClick: (e: MouseEvent) => {
                      e.stopPropagation();
                      onAlongStopClick(st);
                    },
                  },
                  h('span', { class: 'idx' }, String(i + 1)),
                  st.name || '未命名站点',
                  st.inRadius
                    ? st.dist <= 35
                      ? h('span', { class: 'to-you' }, '· 就在中心')
                      : null
                    : h('span', { class: 'away' }, `· ${(st.dist / 1000).toFixed(1)} km`),
                ),
              ),
            ),
            d.allStops.length > ALONG_STOP_LIMIT
              ? h('div', { class: 'detail-note' }, `… 还有 ${d.allStops.length - ALONG_STOP_LIMIT} 个站未显示`)
              : null,
          ),
        ),
      ),
    );
  }

  if (!line.segments.length) {
    nodes.push(
      h(
        'p',
        { class: 'detail-note' },
        isAmapSource()
          ? '高德地图没有返回这条线路的路径几何，地图上画不出线，只能列出站点。'
          : 'OSM 里这条线路关系没有路径几何，地图上画不出线，只能列出站点。',
      ),
    );
  } else if (!line.displayStopKeys.length) {
    nodes.push(
      h('p', { class: 'detail-note' }, '这条线路包含半径内的途经节点，但成员里没有可识别的站点信息。'),
    );
  }

  // 数据是旧版抓的：沿途站有位置但没有名字（联网后「更新数据」可补全）
  const unnamed = dirGroups.reduce((n, d) => n + d.allStops.filter((s) => !s.named).length, 0);
  if (unnamed) {
    nodes.push(
      h(
        'p',
        { class: 'detail-note' },
        `其中 ${unnamed} 个站没名字（这份数据是旧版抓的，联网后点页脚「更新数据」重新下载即可补全站名）。`,
      ),
    );
  }

  if (isAmapSource()) {
    nodes.push(
      h(
        'div',
        { class: 'detail-note' },
        `${line.relIds.length} 条高德公交线路 · ${line.segments.length} 段路径 · 线路与站序取自高德地图`,
      ),
    );
  } else {
    const relId = line.relIds[0];
    nodes.push(
      h(
        'div',
        { class: 'detail-note' },
        `${line.relIds.length} 个 OSM 路径关系 · ${line.segments.length} 段路径 · `,
        h(
          'a',
          {
            class: 'detail-link',
            href: `https://www.openstreetmap.org/relation/${relId}`,
            target: '_blank',
            rel: 'noreferrer',
          },
          '在 OSM 查看来源',
        ),
      ),
    );
  }
  return h('div', { class: 'line-detail' }, nodes);
}

function renderLinesTab(): HTMLElement | DocumentFragment {
  const { model } = state;
  if (!model) return h('div');
  if (!model.stops.length) {
    return emptyState({
      art: 'bus',
      title: '这个范围里没有找到公交站',
      desc: isAmapSource()
        ? '高德地图在这一带也没有返回公交站。试试放大半径、换个位置，或直接点「地图选点」到主干道路口试试。'
        : 'OSM 在这一带可能没有标注站台。试试放大半径、换一个位置，或直接点「地图选点」到路口试试。',
      action: shouldSuggestAmapKey() ? amapConfigButton() : null,
    });
  }
  if (!model.lines.length) {
    return emptyState({
      art: 'route',
      title: `找到 ${model.stops.length} 个站点，但没有线路关系包含它们`,
      desc: isAmapSource()
        ? '高德地图只返回了站台、没有可用的线路信息；可以换个位置再试。'
        : '通常是 OSM 只画了站台、还没画 route 关系；可以换到更中心的位置试试。',
      action: shouldSuggestAmapKey() ? amapConfigButton() : null,
    });
  }

  const frag = document.createDocumentFragment();
  const selLineKeys = new Set(selLines());
  const topKey = selTop()?.kind === 'line' ? selTop()?.key : null;
  for (const line of model.lines) {
    const selected = selLineKeys.has(line.key);
    const expanded = topKey === line.key;
    const c = displayColor(line);
    // 夜间面板是深色，线路号用提亮的字；白天面板是浅色，直接用压暗后的本色
    const badgeText = state.theme === 'day' ? c : lighten(c, 0.3);
    const badgeBg = state.theme === 'day' ? '1f' : '30';
    const badgeEdge = state.theme === 'day' ? '3d' : '66';
    frag.append(
      h(
        'article',
        { class: `line${selected ? ' is-selected' : ''}`, dataset: { line: line.key } },
        h(
          'button',
          {
            type: 'button',
            class: 'line-head',
            'aria-expanded': expanded ? 'true' : 'false',
            onClick: () => selectLine(line.key),
          },
          h('span', { class: 'line-swatch', style: { background: c } }),
          h(
            'span',
            {
              class: 'line-badge',
              style: {
                background: tint(c, badgeBg),
                color: badgeText,
                boxShadow: `inset 0 0 0 1px ${tint(c, badgeEdge)}`,
              },
            },
            line.badge,
          ),
          h(
            'span',
            { class: 'line-main' },
            h('span', { class: 'line-title' }, line.title),
            h('span', { class: 'line-sub' }, lineSubtitle(line)),
          ),
          h('span', { class: 'line-count' }, `${line.displayStopKeys.length} 站`),
        ),
        expanded ? renderLineDetail(line) : null,
      ),
    );
  }
  return frag;
}

function renderStopsTab(): HTMLElement | DocumentFragment {
  const { model } = state;
  if (!model) return h('div');
  if (!model.stops.length) {
    return emptyState({
      art: 'pin',
      title: '这个范围里没有找到公交站',
      desc: '试试放大半径或换个位置。',
    });
  }
  const frag = document.createDocumentFragment();
  const selStopKeys = new Set(selStops());
  const pickedStops = selStops()
    .map((k) => findStopInfo(k))
    .filter((s): s is StopInfo => Boolean(s));
  if (pickedStops.length) {
    const last = pickedStops[pickedStops.length - 1];
    // 该站服务的线路：点一条就叠加成下一层（线路 → 站 → 线路 → …）
    const serving = (last.lines || [])
      .map((k) => state.lineByKey.get(k))
      .filter((l): l is Line => Boolean(l));
    frag.append(
      h(
        'div',
        { class: 'radar-banner' },
        h(
          'span',
          {},
          pickedStops.length === 1
            ? `站点辐射 · ${h('b', {}, last.name)} · 经过 ${serving.length} 条线路`
            : `已选 ${pickedStops.length} 个站 · ${pickedStops.map((s) => s.name).join('、')}`,
        ),
        serving.length
          ? h(
              'div',
              { class: 'chips' },
              serving.map((l) =>
                h(
                  'button',
                  {
                    class: 'stop-chip',
                    type: 'button',
                    title: `叠加这条线路：${l.title}`,
                    onClick: (e: MouseEvent) => {
                      e.stopPropagation();
                      selectLine(l.key);
                    },
                  },
                  l.badge,
                ),
              ),
            )
          : null,
        h('button', { class: 'link-btn', type: 'button', onClick: () => clearSelection() }, '清除'),
      ),
    );

    // N 站可达：从最后选中的站点上车，最多坐 1 / 3 / 5 站能到哪些站
    const reachLines = new Map<string, Line>();
    for (const m of state.models) for (const l of m.lines) if (!reachLines.has(l.key)) reachLines.set(l.key, l);
    const reach5 = computeReach([...reachLines.values()], last.key, 5);
    const countUpTo = (n: number): number => {
      let c = 0;
      for (const [k, st] of reach5) if (k !== last.key && st <= n) c++;
      return c;
    };
    if (reach5.size > 1) {
      frag.append(
        h(
          'div',
          { class: 'reach-bar' },
          h(
            'span',
            {},
            state.reachSteps > 0
              ? `从 ${last.name} 出发 · ${state.reachSteps} 站内可达 ${countUpTo(state.reachSteps)} 站`
              : '站数可达：从该站上车最多坐几站',
          ),
          ...[1, 3, 5].map((n) =>
            h(
              'button',
              {
                type: 'button',
                class: `reach-chip${state.reachSteps === n ? ' is-on' : ''}`,
                dataset: { reach: String(n) },
                'aria-pressed': state.reachSteps === n ? 'true' : 'false',
                title: `高亮从该站出发 ${n} 站内能到的站点（地图上的橙色小圆点）`,
                onClick: (e: MouseEvent) => {
                  e.stopPropagation();
                  toggleReach(n);
                },
              },
              `${n} 站`,
              h('span', { class: 'n' }, String(countUpTo(n))),
            ),
          ),
          state.reachSteps > 0 ? h('span', {}, '· 点橙色小圆点可继续跳转') : null,
        ),
      );
    }
  }
  for (const st of model.stops) {
    const selected = selStopKeys.has(st.key);
    frag.append(
      h(
        'button',
        {
          type: 'button',
          class: `stop${selected ? ' is-selected' : ''}`,
          dataset: { stop: st.key },
          title: `${st.name} · 距中心 ${st.dist} m`,
          onClick: () => selectStop(st.key),
        },
        h('span', { class: 'stop-dot', 'aria-hidden': 'true' }),
        h(
          'span',
          { class: 'stop-main' },
          h(
            'span',
            { class: 'stop-top' },
            h('span', { class: 'stop-name' }, st.name),
            h('span', { class: 'stop-dist' }, `${st.dist} m`),
          ),
          h(
            'span',
            { class: 'stop-lines' },
            st.lines.map((k) => {
              const l = state.lineByKey.get(k);
              if (!l) return null;
              const c = displayColor(l);
              return h(
                'span',
                {
                  class: 'mini-badge',
                  style: {
                    background: tint(c, state.theme === 'day' ? '1f' : '30'),
                    color: state.theme === 'day' ? c : lighten(c, 0.36),
                    boxShadow: `inset 0 0 0 1px ${tint(c, state.theme === 'day' ? '3d' : '59')}`,
                  },
                },
                l.badge,
              );
            }),
          ),
        ),
      ),
    );
  }
  return frag;
}

function renderList(): void {
  if (state.loading) {
    els.list.replaceChildren(skeleton());
    return;
  }
  if (!state.model) {
    els.list.replaceChildren();
    return;
  }
  els.list.replaceChildren(state.tab === 'stops' ? renderStopsTab() : renderLinesTab());
}

/* ---------------- 选择层级（面包屑） ---------------- */

/**
 * 顶部的选择链：线路 → 站 → 线路 → …
 * 点某一层就切回那一层（它更深的选择会被清掉）。
 */
function renderSelChain(): void {
  const box = els.selChain;
  if (!box) return;
  const stack = state.selStack;
  if (!stack.length) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  box.hidden = false;
  const chips = stack.map((item, i) => {
    const isLine = item.kind === 'line';
    const line = isLine ? mapView.getLine(item.key) || state.lineByKey.get(item.key) || null : null;
    const stop = isLine ? null : findStopInfo(item.key);
    const label = isLine ? line?.badge ?? '线路' : stop?.name || '未命名站点';
    const isGhost = isLine && !line;
    const dot =
      isLine && line
        ? h('i', { class: 'chain-dot', style: { background: line.color || displayColor(line) } })
        : null;
    return h(
      'span',
      {
        class: `chain-chip${isLine ? ' is-line' : ' is-stop'}${i === stack.length - 1 ? ' is-last' : ''}${
          isGhost ? ' is-ghost' : ''
        }`,
      },
      h(
        'button',
        {
          class: 'chain-main',
          type: 'button',
          title: i === stack.length - 1 ? '当前层级' : '切回这一层（更深的选择会被清掉）',
          onClick: () => {
            state.selStack = stack.slice(0, i + 1);
            afterSelect();
          },
        },
        dot,
        label,
      ),
      h(
        'button',
        {
          class: 'chain-x',
          type: 'button',
          title: '去掉这一层（更深的一起去掉）',
          'aria-label': `去掉 ${label}`,
          onClick: () => {
            state.selStack = stack.slice(0, i);
            afterSelect();
          },
        },
        '×',
      ),
    );
  });
  box.replaceChildren(
    h('span', { class: 'chain-label' }, '已选'),
    ...chips,
    h(
      'button',
      { class: 'chain-clear', type: 'button', title: '清空全部选择', onClick: () => clearSelection() },
      '清空',
    ),
  );
}

/* ---------------- 渲染：状态栏 / 页脚 ---------------- */

function sourceText(): string {
  if (state.loading) {
    if (state.loading.provider === 'amap') return '正在查询高德地图实时数据…';
    return state.loading.kind === 'city' ? '正在下载城市公交数据…' : '正在查询 Overpass 实时数据…';
  }
  if (state.error) {
    return state.error.kind === 'city'
      ? '城市数据下载失败 · 可重试或载入内置示例'
      : '实时查询失败 · 可重试或载入内置示例';
  }
  if (state.hint) return '已取消查询';
  const s = state.source;
  if (!s) return '线路几何取自 OSM route 关系';
  if (s.kind === 'city') {
    const ageMs = s.capturedAt ? Math.max(0, Date.now() - new Date(s.capturedAt).getTime()) : 0;
    const days = Math.floor(ageMs / 86_400_000);
    const sum = s.summary;
    const full = sum
      ? `全城 ${Number(sum.stopCount).toLocaleString('zh-CN')} 站 / ${sum.lineCount} 线 · `
      : '';
    return `城市数据 · ${s.label || ''} · ${full}更新于 ${fmtTime(s.capturedAt)}${days >= 7 ? `（${days} 天前，可点刷新更新）` : ''} · OSM 数据 ${fmtTime(s.osmTimestamp)}`;
  }
  if (s.kind === 'demo') {
    return `内置示例快照 · ${s.label || ''} · OSM 数据 ${fmtTime(s.osmTimestamp)} · 采集 ${fmtTime(s.capturedAt)}`;
  }
  if (s.kind === 'amap') {
    const when = s.cached
      ? `本机缓存 · 采集于 ${fmtTime(s.capturedAt)}`
      : `实时查询 · 用时 ${((s.elapsedMs ?? 0) / 1000).toFixed(1)} 秒`;
    return `高德地图 · ${s.label || '当前城市'} · ${when}（坐标已从 GCJ-02 纠偏到 WGS-84）`;
  }
  if (s.kind === 'cache') {
    return `本地缓存 · ${s.mirror || 'overpass'} · 采集 ${fmtTime(s.capturedAt)} · OSM 数据 ${fmtTime(s.osmTimestamp)}`;
  }
  return `实时查询 · ${s.mirror} · 用时 ${((s.elapsedMs ?? 0) / 1000).toFixed(1)} 秒 · OSM 数据 ${fmtTime(s.osmTimestamp)}`;
}

function syncControls(): void {
  updateRadiusUI();
  els.coord.replaceChildren(
    h('span', {}, `中心 ${state.center.lat.toFixed(5)}, ${state.center.lon.toFixed(5)}`),
    h('span', {}, `半径 ${formatRadius(state.radius)}`),
  );
  const city = findCity(state.center.lat, state.center.lon);
  const refreshLabel = city
    ? `更新 ${city.label} 全市公交数据（重新下载并覆盖本机缓存）`
    : '忽略缓存，重新实时查询当前位置';
  const refreshTitle = refreshArmed
    ? `${refreshLabel} —— 再点一次「确认更新」才会执行`
    : refreshLabel;
  els.btnRefresh.title = refreshTitle;
  els.btnRefresh.setAttribute('aria-label', refreshTitle);
  els.btnRefresh.classList.toggle('is-busy', !!state.loading);
  els.btnRefresh.disabled = !!state.loading;
  if (state.loading && refreshArmed) setRefreshArmed(false);
  const src = sourceText();
  els.footSource.textContent = src;
  els.footSource.title = src;
}

function syncAttribution(): void {
  const amap = state.source?.kind === 'amap' || state.loading?.provider === 'amap';
  if (amap) {
    els.footAttr.replaceChildren(
      '数据 © ',
      h('a', { href: 'https://www.amap.com/', target: '_blank', rel: 'noreferrer' }, '高德地图'),
      '（GCJ-02 已纠偏为 WGS-84）',
    );
  } else {
    els.footAttr.replaceChildren(
      '数据 © ',
      h(
        'a',
        { href: 'https://www.openstreetmap.org/copyright', target: '_blank', rel: 'noreferrer' },
        'OpenStreetMap',
      ),
      ' contributors（ODbL）',
    );
  }
}

function renderAll(): void {
  syncAttribution();
  renderNotice();
  renderSelChain();
  renderStats();
  renderTabs();
  renderList();
  renderLabelsButton();
  renderSearch();
  syncControls();
  renderSheet();
  renderSettingsButton();
}

/* ---------------- 数据源设置：高德 Key（仅存本机 localStorage） ---------------- */

function maskAmapKey(k: string): string {
  if (k.length <= 8) return `${k.slice(0, 2)}…${k.slice(-2)}`;
  return `${k.slice(0, 4)}…${k.slice(-4)}`;
}

function amapConfigButton(label = '配置高德 Key'): HTMLButtonElement {
  return h('button', { class: 'btn', type: 'button', onClick: () => openSettings() }, label) as HTMLButtonElement;
}

/** 当前坐标在中国大陆、OSM 没数据或查询失败，且还没配高德 Key 时，才提示去配置 */
function shouldSuggestAmapKey(): boolean {
  if (hasAmapKey()) return false;
  if (!amapCovers(state.center.lat, state.center.lon)) return false;
  if (state.error) return true;
  return !state.model || state.model.stats.lineCount === 0;
}

function renderSettingsButton(): void {
  const has = !!amapKey();
  const label = has ? '数据源设置（高德 Key 已配置）' : '数据源设置（高德 Key 未配置）';
  els.btnSettings.title = label;
  els.btnSettings.setAttribute('aria-label', label);
  els.btnSettings.classList.toggle('is-unset', !has);
}

function renderAmapKeyStatus(): void {
  const saved = amapKey();
  els.amapKeyStatus.className = `dlg-status${saved ? ' is-ok' : ''}`;
  els.amapKeyStatus.replaceChildren(
    h('span', { class: 'status-dot', 'aria-hidden': 'true' }),
    saved ? `已保存在本机：${maskAmapKey(saved)}` : '未配置 · 目前只使用 OpenStreetMap / Overpass',
  );
  renderSettingsButton();
}

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

async function refreshStorageUsage(): Promise<void> {
  const el = els.storageUsage;
  try {
    if (!navigator.storage?.estimate) {
      el.textContent = '此浏览器不支持读取缓存占用；已下载的城市 / 区域数据会保存在本机。';
      return;
    }
    const est = await navigator.storage.estimate();
    if (typeof est.usage !== 'number') {
      el.textContent = '暂时读不到缓存占用；已下载的城市 / 区域数据会保存在本机。';
      return;
    }
    let persisted = false;
    try {
      persisted = (await navigator.storage.persisted?.()) || false;
    } catch {
      persisted = false;
    }
    el.textContent =
      `本机已用约 ${formatBytes(est.usage)}${est.quota ? `（配额约 ${formatBytes(est.quota)}）` : ''}` +
      `${persisted ? ' · 已开启持久化存储' : ''}。包含已下载的城市 / 区域公交数据、地图瓦片与离线外壳；清除缓存不会删掉高德 Key。`;
  } catch {
    el.textContent = '读取本机缓存占用失败。';
  }
}

/* ---------------- 城市离线包管理 ---------------- */

let cityPacks: CityCacheInfo[] = [];
let cityBusy = false;
let cityActionSeq = 0;
let armedDeleteCity = '';
let deleteArmTimer = 0;

function cityPackLabel(id: string): string {
  return cityById(id)?.label ?? id;
}

function formatSavedAt(ts: number): string {
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function renderCityPacks(): void {
  if (!cityPacks.length) {
    els.cityCacheList.replaceChildren(
      h('div', { class: 'city-empty' }, '还没有下载城市离线包；下方选择城市即可提前下载，之后离线也能查看。'),
    );
  } else {
    const rows: HTMLElement[] = [];
    for (const pack of cityPacks) {
      const saved = formatSavedAt(pack.savedAt);
      const lineCount = pack.summary?.lineCount;
      const meta = [
        formatBytes(pack.bytes),
        typeof lineCount === 'number' ? `${lineCount} 条线路` : null,
        saved ? `${saved} 下载` : null,
      ]
        .filter(Boolean)
        .join(' · ');
      rows.push(
        h(
          'div',
          { class: 'city-pack', role: 'listitem' },
          h(
            'div',
            { class: 'city-pack-main' },
            h('strong', { class: 'city-pack-name' }, cityPackLabel(pack.cityId)),
            h('span', { class: 'city-pack-meta' }, meta),
          ),
          h(
            'div',
            { class: 'city-pack-actions' },
            h(
              'button',
              {
                class: 'btn dlg-btn-sm',
                type: 'button',
                disabled: cityBusy,
                dataset: { cityAction: 'update', cityId: pack.cityId },
              },
              '更新',
            ),
            h(
              'button',
              {
                class: `btn dlg-btn-sm dlg-danger${armedDeleteCity === pack.cityId ? ' is-armed' : ''}`,
                type: 'button',
                disabled: cityBusy,
                dataset: { cityAction: 'delete', cityId: pack.cityId },
              },
              armedDeleteCity === pack.cityId ? '再点确认' : '删除',
            ),
          ),
        ),
      );
    }
    els.cityCacheList.replaceChildren(...rows);
  }
  const cached = new Set(cityPacks.map((p) => p.cityId));
  const choices = CITIES.filter((c) => !cached.has(c.id));
  els.selCityDownload.replaceChildren(
    ...(choices.length
      ? choices.map((c) => h('option', { value: c.id }, c.label))
      : [h('option', { value: '' }, '已全部缓存')]),
  );
  els.selCityDownload.disabled = cityBusy || choices.length === 0;
  els.btnCityDownload.disabled = cityBusy || choices.length === 0;
  els.btnCityDownload.textContent = cityBusy ? '处理中…' : choices.length ? '预下载' : '已全部缓存';
  els.btnCityListRefresh.disabled = cityBusy;
}

function resetDeleteArm(): void {
  if (!armedDeleteCity) return;
  armedDeleteCity = '';
  window.clearTimeout(deleteArmTimer);
  if (els.dlgSettings.open) renderCityPacks();
}

async function refreshCityPacks(): Promise<void> {
  cityPacks = await listCityCaches();
  renderCityPacks();
}

async function downloadCityPack(cityId: string): Promise<void> {
  const city = cityById(cityId);
  if (!city || cityBusy) return;
  if (isOffline()) {
    toast('当前处于离线状态，联网后再下载城市离线包', 'error', 4000);
    return;
  }
  cityBusy = true;
  const seq = ++cityActionSeq;
  resetDeleteArm();
  renderCityPacks();
  try {
    const res = await queryCityOverpass({
      city,
      onProgress: (p) => {
        if (seq !== cityActionSeq) return;
        els.cityCacheList
          .querySelector('.city-empty')
          ?.replaceChildren(document.createTextNode(`正在下载 ${city.label}… ${p.mirror ?? ''}`));
      },
    });
    const data = compactRaw(res.data);
    const value: CityCacheValue = {
      res: {
        data,
        summary: summarizeRaw(data),
        mirror: res.mirror,
        elapsedMs: res.elapsedMs,
        osmTimestamp: res.data?.osm3s?.timestamp_osm_base ?? null,
      },
    };
    const stored = await citySet(city.id, value);
    if (!stored) {
      toast('浏览器存储写入失败：本次下载没有保存下来', 'error', 5000);
      return;
    }
    // 当前视角正好在这座城市：把刚下载的数据换成当前区域，地图立刻用上新版本
    const currentCity = findCity(state.origin.lat, state.origin.lon);
    if (currentCity?.id === city.id) {
      const rec = await cityGet(city.id);
      if (rec) {
        seedCityRecord(state.origin, state.radius, city, rec);
        reconcile({ animate: false });
      }
    }
    await refreshCityPacks();
    void refreshStorageUsage();
    toast(`已下载 ${city.label} 离线包：${value.res.summary?.lineCount ?? 0} 条线路`, 'info', 4200);
  } catch (err) {
    if (seq === cityActionSeq) {
      toast(
        `下载 ${city.label} 失败：${(err instanceof Error ? err.message : String(err)) || '未知错误'}`,
        'error',
        5200,
      );
    }
  } finally {
    if (seq === cityActionSeq) {
      cityBusy = false;
      renderCityPacks();
    }
  }
}

async function deleteCityPack(cityId: string): Promise<void> {
  if (cityBusy) return;
  if (armedDeleteCity !== cityId) {
    resetDeleteArm();
    armedDeleteCity = cityId;
    renderCityPacks();
    toast(`再点一次「确认」删除 ${cityPackLabel(cityId)} 的离线包`, 'info', 4000);
    deleteArmTimer = window.setTimeout(resetDeleteArm, 4000);
    return;
  }
  resetDeleteArm();
  cityBusy = true;
  const seq = ++cityActionSeq;
  renderCityPacks();
  const ok = await deleteCityCache(cityId);
  if (seq === cityActionSeq) {
    cityBusy = false;
    if (ok) {
      await refreshCityPacks();
      void refreshStorageUsage();
      toast(`已删除 ${cityPackLabel(cityId)} 的离线包`, 'info', 3600);
    } else {
      toast('删除失败：请关闭其它标签页后重试', 'error', 5000);
      renderCityPacks();
    }
  }
}

let clearArmed = false;
let clearArmedTimer = 0;

function resetClearArmed(): void {
  if (!clearArmed) return;
  clearArmed = false;
  window.clearTimeout(clearArmedTimer);
  els.btnCacheClear.textContent = '清除缓存';
}

function openSettings(): void {
  if (els.dlgSettings.open) return;
  els.inpAmapKey.value = amapKey();
  els.inpAmapKey.type = 'password';
  els.btnKeyEye.textContent = '显示';
  els.btnKeyEye.setAttribute('aria-pressed', 'false');
  renderAmapKeyStatus();
  resetClearArmed();
  els.storageUsage.textContent = '正在读取本机缓存占用…';
  void refreshStorageUsage();
  void refreshCityPacks();
  els.dlgSettings.showModal();
  requestAnimationFrame(() => {
    els.inpAmapKey.focus();
    els.inpAmapKey.select();
  });
}

function closeSettings(): void {
  resetClearArmed();
  resetDeleteArm();
  if (els.dlgSettings.open) els.dlgSettings.close();
}

function saveAmapKeyFromDialog(): void {
  const hadKey = hasAmapKey();
  const next = els.inpAmapKey.value.trim();
  const ok = setAmapKey(next);
  closeSettings();
  if (!ok && next) {
    toast('浏览器存储不可用，Key 无法保存到本机（请检查隐私模式或存储权限）', 'error', 5200);
    renderAll();
    return;
  }
  const hasKey = hasAmapKey();
  renderAmapKeyStatus();
  if (!hasKey) {
    toast(hadKey || next === '' ? '已清除保存在本机的高德 Key' : '未填写 Key，未做更改', 'info', 3000);
    renderAll();
    return;
  }
  // 之前没有 Key（或当前正因为没线路/报错而失败）时，保存后自动重查当前范围
  const failed = !!state.error || !state.model || state.model.stats.lineCount === 0;
  if (!state.loading && (!hadKey || failed)) {
    toast('已保存高德 Key 到本机，正在重新查询当前范围…', 'info', 3600);
    renderAll();
    runQuery({ force: true });
  } else {
    toast('已保存高德 Key 到本机，仅保存在这个浏览器里', 'info', 3000);
    renderAll();
  }
}

/* ---------------- URL 分享状态 ---------------- */

function shareHash(): string {
  return (
    '#' +
    encodeView({
      lat: state.origin.lat,
      lon: state.origin.lon,
      radius: state.origin.radius,
      stack: state.selStack,
      theme: state.themeMode,
      basemap: state.basemapVisible,
      labels: state.lineLabels,
    })
  );
}

function currentShareUrl(): string {
  try {
    return `${location.origin}${location.pathname}${location.search}${shareHash()}`;
  } catch {
    return location.href;
  }
}

/** 把当前视角状态写回地址栏 hash（replaceState，不产生历史记录） */
function syncShareHash(): void {
  if (!hashSyncEnabled) return;
  try {
    const hash = shareHash();
    if (hash === lastShareHash) return;
    lastShareHash = hash;
    history.replaceState(null, '', `${location.pathname}${location.search}${hash}`);
    if (!hashRestoredFromLink) {
      try {
        sessionStorage.setItem(AUTO_HASH_KEY, hash);
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* file:// 等环境不允许改地址：忽略 */
  }
}

/* ---------------- 本地搜索（线路号 / 站名） ---------------- */

let searchQuery = '';
let searchHits: SearchHit[] = [];

function searchLinesPool(): Line[] {
  const seen = new Set<string>();
  const lines: Line[] = [];
  for (const m of state.models) {
    for (const l of m.lines) {
      if (seen.has(l.key)) continue;
      seen.add(l.key);
      lines.push(l);
    }
  }
  return lines;
}

function searchLineBadge(line: Line): HTMLElement {
  const c = displayColor(line);
  return h(
    'span',
    {
      class: 'search-badge',
      style: {
        background: tint(c, state.theme === 'day' ? '22' : '33'),
        color: state.theme === 'day' ? c : lighten(c, 0.3),
        boxShadow: `inset 0 0 0 1px ${tint(c, '55')}`,
      },
    },
    line.badge,
  );
}

function renderSearch(): void {
  const q = searchQuery.trim();
  els.btnSearchClear.hidden = !searchQuery;
  if (!q) {
    searchHits = [];
    els.searchResults.hidden = true;
    els.searchResults.replaceChildren();
    return;
  }
  const lines = searchLinesPool();
  const stops = [...state.stopInfoByKey.values()];
  searchHits = searchAll(lines, stops, q, 8);
  els.searchResults.hidden = false;
  if (!searchHits.length) {
    els.searchResults.replaceChildren(
      h(
        'div',
        { class: 'search-empty' },
        state.loading
          ? '数据还在加载，稍等一下再搜…'
          : '当前已加载的线路和站点里没有匹配项；试试更完整的线路号 / 站名，或先更新数据、换个范围。',
      ),
    );
    return;
  }
  const rows: HTMLElement[] = [];
  for (const hit of searchHits) {
    if (hit.type === 'line') {
      const line = lines.find((l) => l.key === hit.key);
      if (!line) continue;
      rows.push(
        h(
          'button',
          {
            type: 'button',
            class: 'search-row is-line',
            role: 'option',
            dataset: { searchLine: line.key },
            onClick: () => chooseSearchHit(hit),
          },
          h('span', { class: 'search-kind' }, '线路'),
          searchLineBadge(line),
          h(
            'span',
            { class: 'search-main' },
            h('span', { class: 'search-title' }, line.title),
            h('span', { class: 'search-sub' }, `${lineSubtitle(line)} · 半径内 ${line.displayStopKeys.length} 站`),
          ),
        ),
      );
    } else {
      const stop = state.stopInfoByKey.get(hit.key);
      if (!stop) continue;
      const serving = stop.lines?.length || 0;
      rows.push(
        h(
          'button',
          {
            type: 'button',
            class: 'search-row',
            role: 'option',
            dataset: { searchStop: stop.key },
            onClick: () => chooseSearchHit(hit),
          },
          h('span', { class: 'search-kind' }, '站点'),
          h(
            'span',
            { class: 'search-main' },
            h('span', { class: 'search-title' }, stop.name || '未命名站点'),
            h(
              'span',
              { class: 'search-sub' },
              `${stop.inRadius ? `${stop.dist} m` : `范围外 ${(stop.dist / 1000).toFixed(1)} km`} · ${
                serving ? `经过 ${serving} 条线路` : '位于线路沿途'
              }`,
            ),
          ),
        ),
      );
    }
  }
  els.searchResults.replaceChildren(...rows);
}

function clearSearch(): void {
  searchQuery = '';
  els.inpSearch.value = '';
  renderSearch();
}

function chooseSearchHit(hit: SearchHit): void {
  if (state.loading) {
    toast('数据加载中，稍等一下再选', 'info', 2600);
    return;
  }
  if (!state.model) return;
  clearSearch();
  if (hit.type === 'line') selectLine(hit.key);
  else selectStop(hit.key);
  els.inpSearch.blur();
}

/* ---------------- 换乘查询（A → B） ---------------- */

function tripStopPool(): StopInfo[] {
  return [...state.stopInfoByKey.values()].filter((s) => s.name && s.name !== '未命名站点');
}

function openTrip(): void {
  if (els.dlgTrip.open) return;
  // datalist：同名站只列一次（按站名去重）
  const names = new Set<string>();
  for (const s of tripStopPool()) names.add(s.name.trim());
  const sorted = [...names].filter(Boolean).sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
  els.tripStopList.replaceChildren(...sorted.map((n) => h('option', { value: n })));
  const top = selTop();
  const selectedStop = top?.kind === 'stop' ? findStopInfo(top.key) : null;
  if (selectedStop?.name && selectedStop.name !== '未命名站点') els.inpTripFrom.value = selectedStop.name;
  els.tripResults.replaceChildren();
  els.dlgTrip.showModal();
  requestAnimationFrame(() => {
    const target = els.inpTripFrom.value.trim() ? els.inpTripTo : els.inpTripFrom;
    target.focus();
  });
}

function closeTrip(): void {
  if (els.dlgTrip.open) els.dlgTrip.close();
}

function tripColorStyle(line: Line | undefined): Record<string, string> {
  const c = line ? displayColor(line) : '#64748b';
  return {
    background: tint(c, state.theme === 'day' ? '22' : '33'),
    color: state.theme === 'day' ? c : lighten(c, 0.3),
    boxShadow: `inset 0 0 0 1px ${tint(c, '55')}`,
  };
}

function tripBadgeEl(line: Line | undefined, key: string): HTMLElement {
  return h('span', { class: 'trip-badge', style: tripColorStyle(line) }, line?.badge || key);
}

function pickTripLine(key: string, note = ''): void {
  closeTrip();
  if (state.loading) {
    toast('数据还在加载，稍后再在图上查看', 'info', 2800);
    return;
  }
  if (!state.model) return;
  const badge = state.lineByKey.get(key)?.badge || mapView.getLine(key)?.badge || key;
  selectLine(key);
  toast(note ? `已选中 ${badge} · ${note}` : `已选中 ${badge}`, 'info', 3400);
}

function runTrip(): void {
  const stops = tripStopPool();
  const fromName = els.inpTripFrom.value.trim();
  const toName = els.inpTripTo.value.trim();
  const out = els.tripResults;
  if (!fromName || !toName) {
    out.replaceChildren(h('div', { class: 'trip-empty trip-error' }, '请填写起点站和终点站。'));
    return;
  }
  // 同名站点可能分上下行两个站台：把同名站点的 key 一起交给换乘计算
  const fromStops = findStopsByName(stops, fromName);
  const toStops = findStopsByName(stops, toName);
  if (!fromStops.length || !toStops.length) {
    const missing = [!fromStops.length ? `起点「${fromName}」` : '', !toStops.length ? `终点「${toName}」` : '']
      .filter(Boolean)
      .join('、');
    out.replaceChildren(
      h(
        'div',
        { class: 'trip-empty trip-error' },
        `当前已加载的站点里找不到 ${missing}；请从下拉提示里选站名，或先加载那片区域。`,
      ),
    );
    return;
  }
  const fromKeys = fromStops.map((s) => s.key);
  const toKeys = toStops.map((s) => s.key);
  if (fromKeys.every((k) => toKeys.includes(k)) && toKeys.every((k) => fromKeys.includes(k))) {
    out.replaceChildren(h('div', { class: 'trip-empty' }, '起点和终点是同一个站。'));
    return;
  }
  const lines = searchLinesPool();
  const plan = planTripMany(lines, fromKeys, toKeys);
  renderTripResults(plan, fromStops[0], toStops[0], lines);
}

function renderTripResults(plan: TripPlan, from: StopInfo, to: StopInfo, lines: Line[]): void {
  const byKey = new Map(lines.map((l) => [l.key, l]));
  const out = els.tripResults;
  const nodes: HTMLElement[] = [];
  if (!plan.direct.length && !plan.transfers.length) {
    out.replaceChildren(
      h(
        'div',
        { class: 'trip-empty' },
        `没有找到从「${from.name}」到「${to.name}」的直达或一次同站换乘方案；可能超出了当前已加载的线路数据，换个已下载的范围再试。`,
      ),
    );
    return;
  }
  if (plan.direct.length) {
    nodes.push(h('div', { class: 'trip-summary' }, `直达 · ${plan.direct.length} 条线路`));
    for (const d of plan.direct) {
      const line = byKey.get(d.lineKey);
      nodes.push(
        h(
          'button',
          {
            type: 'button',
            class: 'trip-row',
            dataset: { tripDirect: d.lineKey },
            title: `在图上选中 ${line?.badge || d.lineKey}`,
            onClick: () => pickTripLine(d.lineKey),
          },
          h('span', { class: 'trip-tag' }, '直达'),
          tripBadgeEl(line, d.lineKey),
          h(
            'span',
            { class: 'trip-legs' },
            h('span', {}, `${from.name} → ${to.name}`),
            h('span', { class: 'trip-arrow' }, `· ${d.stops} 站`),
          ),
          h(
            'span',
            { class: 'trip-meta' },
            `${line?.title || d.lineKey}${d.dir ? ` · ${d.dir}` : ''} · 点一下在地图上选中这条线路`,
          ),
        ),
      );
    }
  }
  if (plan.transfers.length) {
    nodes.push(h('div', { class: 'trip-summary' }, `一次换乘（同站换乘）· ${plan.transfers.length} 个方案`));
    for (const t of plan.transfers) {
      const l1 = byKey.get(t.first.lineKey);
      const l2 = byKey.get(t.second.lineKey);
      const transfer = state.stopInfoByKey.get(t.transferKey);
      const transferName = transfer?.name || t.transferKey;
      const l2badge = l2?.badge || t.second.lineKey;
      nodes.push(
        h(
          'button',
          {
            type: 'button',
            class: 'trip-row is-transfer',
            dataset: { tripTransfer: `${t.first.lineKey}|${t.transferKey}|${t.second.lineKey}` },
            title: `在图上选中第 1 程 ${l1?.badge || t.first.lineKey}`,
            onClick: () => pickTripLine(t.first.lineKey, `第 2 程在「${transferName}」换乘 ${l2badge}`),
          },
          h('span', { class: 'trip-tag' }, '一次换乘'),
          h(
            'span',
            { class: 'trip-legs' },
            tripBadgeEl(l1, t.first.lineKey),
            h('span', { class: 'trip-arrow' }, `→ 在 ${transferName} 换 →`),
            tripBadgeEl(l2, t.second.lineKey),
          ),
          h(
            'span',
            { class: 'trip-meta' },
            `共 ${t.totalStops} 站（${t.first.stops} + ${t.second.stops}）· ${from.name} → ${transferName} → ${to.name} · 点一下选中第 1 程`,
          ),
        ),
      );
    }
  }
  out.replaceChildren(...nodes);
}

/* ---------------- 分享当前视角 / 导出 PNG ---------------- */

function openShare(): void {
  if (els.dlgShare.open) return;
  els.inpShareUrl.value = currentShareUrl();
  els.btnShareCopy.textContent = '复制';
  els.dlgShare.showModal();
  requestAnimationFrame(() => {
    els.inpShareUrl.focus();
    els.inpShareUrl.select();
  });
}

function closeShare(): void {
  if (els.dlgShare.open) els.dlgShare.close();
}

async function copyShareUrl(): Promise<void> {
  const url = els.inpShareUrl.value;
  let ok = false;
  try {
    await navigator.clipboard.writeText(url);
    ok = true;
  } catch {
    ok = false;
  }
  if (!ok) {
    try {
      els.inpShareUrl.focus();
      els.inpShareUrl.select();
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
  }
  if (ok) {
    els.btnShareCopy.textContent = '已复制';
    toast('视角链接已复制，发给别人就能打开同一片区域', 'info', 3000);
    window.setTimeout(() => {
      if (els.btnShareCopy) els.btnShareCopy.textContent = '复制';
    }, 1800);
  } else {
    els.inpShareUrl.focus();
    els.inpShareUrl.select();
    toast('浏览器不允许自动复制：链接已全选，请按 Ctrl/⌘ + C', 'error', 4400);
  }
}

function exportCurrentPng(): void {
  const amap = state.source?.kind === 'amap';
  const attribution = amap
    ? '数据 © 高德地图（GCJ-02 已纠偏） · 附近公交线网'
    : '数据 © OpenStreetMap contributors (ODbL) · 附近公交线网';
  const title = `附近公交线网 · 半径 ${formatRadius(state.radius)}${
    state.selStack.length ? ` · 已选 ${state.selStack.length} 层` : ''
  }`;
  const dataUrl = mapView.exportImage({ title, attribution });
  if (!dataUrl) {
    toast('导出图片失败（可能画布内容受限）：可以关闭底图后再导出，或换一个浏览器', 'error', 5200);
    return;
  }
  try {
    const now = new Date();
    const pad2 = (n: number) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(
      now.getHours(),
    )}${pad2(now.getMinutes())}`;
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = `nearby-bus-${stamp}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast('已导出当前画面 PNG', 'info', 3200);
  } catch {
    toast('导出图片失败', 'error', 3600);
  }
}

/* ---------------- 事件绑定 ---------------- */

function bindEvents(): void {
  els.btnLocate.addEventListener('click', () => locateMe());

  els.btnSheet.addEventListener('click', () => {
    const next = !sheetCollapsed;
    setSheetCollapsed(next);
    if (!next) requestAnimationFrame(refitForSheet);
  });

  els.btnPick.addEventListener('click', () => setPickMode(!state.pickMode));

  els.btnRefresh.addEventListener('click', () => {
    if (state.loading) return;
    // 二次确认：更新会重新下载全市数据（耗时较长），避免误触
    if (!refreshArmed) {
      setRefreshArmed(true);
      toast('再点一次「确认更新」才会重新下载数据', 'info', 3200);
      return;
    }
    setRefreshArmed(false);
    runQuery({ force: true });
  });

  // 点别处就取消待确认状态
  document.addEventListener('pointerdown', (e) => {
    if (!refreshArmed) return;
    if (els.btnRefresh?.contains(e.target as Node | null)) return;
    setRefreshArmed(false);
  });

  els.btnBasemap.addEventListener('click', () => {
    setBasemapVisible(!state.basemapVisible);
  });

  // 主题：自动 → 白天 → 夜间 循环
  els.btnTheme?.addEventListener('click', () => {
    themeController.cycle();
  });

  // 数据源设置（高德 Key）：只读写本机 localStorage，不写进代码
  els.btnSettings.addEventListener('click', () => openSettings());
  els.btnSettingsClose.addEventListener('click', () => closeSettings());
  els.btnSettingsCancel.addEventListener('click', () => closeSettings());
  els.formSettings.addEventListener('submit', (e) => {
    e.preventDefault();
    saveAmapKeyFromDialog();
  });
  els.btnAmapClear.addEventListener('click', () => {
    els.inpAmapKey.value = '';
    setAmapKey('');
    renderAmapKeyStatus();
    renderAll();
    toast('已清除保存在本机的高德 Key', 'info', 3000);
    els.inpAmapKey.focus();
  });
  els.btnKeyEye.addEventListener('click', () => {
    const show = els.inpAmapKey.type === 'password';
    els.inpAmapKey.type = show ? 'text' : 'password';
    els.btnKeyEye.textContent = show ? '隐藏' : '显示';
    els.btnKeyEye.setAttribute('aria-pressed', String(show));
    els.inpAmapKey.focus();
  });
  els.btnCacheClear.addEventListener('click', async () => {
    if (!clearArmed) {
      clearArmed = true;
      els.btnCacheClear.textContent = '再点一次清空';
      window.clearTimeout(clearArmedTimer);
      clearArmedTimer = window.setTimeout(resetClearArmed, 4000);
      toast('清除后需联网重新下载已缓存的城市 / 区域数据（高德 Key 与当前画面保留）', 'info', 3800);
      return;
    }
    resetClearArmed();
    els.btnCacheClear.disabled = true;
    const ok = await clearLocalCaches();
    els.btnCacheClear.disabled = false;
    toast(
      ok ? '已清除本机缓存；当前画面保留，刷新页面后会回到内置示例' : '清除缓存时遇到问题，请关闭其他标签页后重试',
      ok ? 'info' : 'error',
      4600,
    );
    void refreshStorageUsage();
    void refreshCityPacks();
  });

  els.btnCityListRefresh.addEventListener('click', () => void refreshCityPacks());
  els.btnCityDownload.addEventListener('click', () => void downloadCityPack(els.selCityDownload.value));
  els.cityCacheList.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('button[data-city-action]');
    const cityId = btn?.dataset.cityId;
    if (!btn || !cityId || btn.disabled) return;
    if (btn.dataset.cityAction === 'delete') void deleteCityPack(cityId);
    else if (btn.dataset.cityAction === 'update') void downloadCityPack(cityId);
  });

  // 点弹窗外的遮罩关闭
  els.dlgSettings.addEventListener('click', (e) => {
    if (e.target === els.dlgSettings) closeSettings();
  });

  window.addEventListener('offline', () => {
    if (state.loading) {
      abortLive();
      state.hint = '网络已断开，已取消这次查询。恢复联网后可重试。';
      renderAll();
    }
    toast('网络已断开：可继续查看本机已缓存的城市与内置示例', 'info', 4200);
  });
  window.addEventListener('online', () => {
    if (state.error?.offline && !state.loading) {
      toast('网络已恢复，正在重新查询当前范围…', 'info', 3200);
      retryQuery();
    } else {
      toast('网络已恢复', 'info', 2600);
    }
  });

  // 滑块：拖动时实时改半径圆与读数，停下后再刷新数据
  els.rngRadius.addEventListener('input', () => {
    const r = sliderToRadius(els.rngRadius.value);
    previewRadius(r);
    scheduleRadiusRefresh();
  });
  els.rngRadius.addEventListener('change', () => {
    clearTimeout(radiusTimer);
    radiusTimer = 0;
    commitRadius(sliderToRadius(els.rngRadius.value));
  });

  // 数字输入：可精确到任意米数
  els.inpRadius.addEventListener('input', () => {
    const v = Number(els.inpRadius.value);
    if (!Number.isFinite(v) || v <= 0) return;
    const r = clampRadius(v);
    previewRadius(r);
    scheduleRadiusRefresh();
  });
  els.inpRadius.addEventListener('change', () => {
    clearTimeout(radiusTimer);
    radiusTimer = 0;
    commitRadius(Number(els.inpRadius.value));
  });

  window.addEventListener('resize', () => syncLabelInsets());

  // 本地搜索
  els.inpSearch.addEventListener('input', () => {
    searchQuery = els.inpSearch.value;
    renderSearch();
  });
  els.inpSearch.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (searchHits.length) chooseSearchHit(searchHits[0]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (searchQuery) clearSearch();
      else els.inpSearch.blur();
    }
  });
  els.btnSearchClear.addEventListener('click', () => {
    clearSearch();
    els.inpSearch.focus();
  });

  // 线路号标注开关
  els.btnLabels.addEventListener('click', () => {
    state.lineLabels = !state.lineLabels;
    mapView.setLineLabels(state.lineLabels);
    saveLabelsPref(state.lineLabels);
    renderLabelsButton();
    syncShareHash();
  });

  // 换乘查询弹窗
  els.btnTrip.addEventListener('click', () => openTrip());
  els.btnTripClose.addEventListener('click', () => closeTrip());
  els.btnTripDone.addEventListener('click', () => closeTrip());
  els.tripForm.addEventListener('submit', (e) => {
    e.preventDefault();
    runTrip();
  });
  els.dlgTrip.addEventListener('click', (e) => {
    if (e.target === els.dlgTrip) closeTrip();
  });

  // 分享 / 导出弹窗
  els.btnShare.addEventListener('click', () => openShare());
  els.btnShareClose.addEventListener('click', () => closeShare());
  els.btnShareDone.addEventListener('click', () => closeShare());
  els.btnShareCopy.addEventListener('click', () => void copyShareUrl());
  els.btnSharePng.addEventListener('click', () => exportCurrentPng());
  els.dlgShare.addEventListener('click', (e) => {
    if (e.target === els.dlgShare) closeShare();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    // 任何弹窗打开时，Esc 交给原生 dialog 关闭，不要顺带清掉地图选择
    if (document.querySelector('dialog[open]')) return;
    if (state.pickMode) {
      setPickMode(false);
      return;
    }
    clearSelection();
  });
}

/* ---------------- 启动 ---------------- */

async function boot(): Promise<void> {
  bindEvents();
  // 分享链接：地址栏 hash 里带着中心点 / 半径 / 选择栈 / 显示设置时按它还原；
  // 但如果这个 hash 是本标签页自己自动同步的（刷新 / 重开同一地址），按正常启动来（自动定位 + 上次半径）
  const shared = isOwnAutoHash() ? null : decodeView(location.hash);
  if (shared?.theme) themeController.setMode(shared.theme);
  state.lineLabels = shared?.labels ?? loadLabelsPref();
  mapView.setLineLabels(state.lineLabels);
  renderLabelsButton();
  // 底图开关：分享链接优先，否则恢复上次的选择（默认显示底图）
  setBasemapVisible(shared?.basemap ?? loadBasemapPref());
  // 半径：分享链接优先，否则恢复上次选择的范围
  state.radiusPref = shared ? shared.radius : loadRadiusPref();
  state.radius = state.radiusPref;
  updateRadiusUI();
  // 窄屏：恢复上次的面板收起状态（默认展开）
  setSheetCollapsed(isMobileSheet() && loadSheetPref(), { persist: false });
  renderSheet();
  initPWA({ installTip: (msg) => toast(msg, 'info', 6200) });

  if (shared) {
    // 从链接还原视角：不自动定位、不覆盖 hash，按中心 + 半径 + 选择栈重新推导
    state.origin = { lat: shared.lat, lon: shared.lon, radius: shared.radius };
    state.center = { lat: shared.lat, lon: shared.lon };
    state.selStack = shared.stack.map((it) => ({ ...it }));
    state.areaStore.clear();
    state.viewScene = null;
    state.appliedModels = null;
    if (demoCovers(shared.lat, shared.lon, shared.radius)) {
      const d = getDemo();
      if (d) seedRecord(state.origin, state.radius, d.raw, demoSource(d));
    }
    hashRestoredFromLink = true;
    hashSyncEnabled = true;
    reconcile({ animate: false, keepZoom: false });
    return;
  }

  hashSyncEnabled = true;
  // 先把内置示例画出来（秒开、零请求），随后用当前定位替换
  const demoLoaded = loadDemo({ initial: true });
  if (!demoLoaded) {
    renderAll();
  } else {
    // 之前下载过这座城市：先用本机数据替换示例，秒开且不联网
    const demoKey = areaKey(state.origin, state.radius);
    const city = findCity(state.center.lat, state.center.lon);
    if (city) {
      const rec = await cityGet(city.id);
      if (
        rec &&
        areaKey(state.origin, state.radius) === demoKey &&
        !state.selStack.length &&
        !loadingKey &&
        !state.loading
      ) {
        seedCityRecord(state.origin, state.radius, city, rec);
        reconcile({ animate: false, keepZoom: false });
      }
    }
  }

  // 默认采用当前定位点（半径沿用上次选择的）
  const located = await locateMe({ silent: true });
  if (located) return;

  // 没拿到定位：留在示例场景，按记住的半径重新出结果
  if (demoLoaded) {
    refreshRadius({ animate: false });
  } else {
    runQuery();
  }
}

boot();
