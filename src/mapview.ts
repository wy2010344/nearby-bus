/**
 * MapLibre 地图视图：底图 + 半径圆 + 线路（每条线独立图层，集束/绕行后的几何）+ 站点 + 选中高亮。
 *
 * 为什么每条线路一个图层：同一路段常有多条公交线完全重叠，如果画在同一个图层里，
 * 只能看到最上层那一条的颜色。这里给每条线一个 GeoJSON 源 + 两个图层（白描边 + 彩色线）。
 * 共线并排偏移、站点集束（停靠线路收拢到站节点）与过站绕行都在 bundling.ts 里烘焙进
 * line.renderSegments（按当前 zoom 的像素尺寸换算成米），缩放结束后重算并刷新数据源。
 * 命中检测不依赖图层委托，而是按屏幕像素距离找最近的那条线。
 */
import * as maplibregl from '../vendor/maplibre-gl.mjs';
import { bundleModel } from './bundling.ts';

// Vite 打包后 MapLibre 的 import.meta.url 指向 bundle 文件，自动推导的 worker 相对路径会失效；
// 这里显式指向 public/ 下原样复制的 worker 文件（base 为相对路径，适配 Pages 子目录）。
maplibregl.setWorkerUrl(new URL(`${import.meta.env.BASE_URL}vendor/maplibre-gl-worker.mjs`, location.href).href);

import { adaptColorForTheme } from './colors.ts';
import type { AlongStop, Line, LonLat, Model, Scene, Stop, StopInfo } from './types.ts';

const ACCENT = '#ff6a2b';

// 底图样式：白天用浅色（Positron），夜间用深色（Dark）
const STYLE_URLS: Record<'day' | 'night', string> = {
  day: 'https://tiles.openfreemap.org/styles/positron',
  night: 'https://tiles.openfreemap.org/styles/dark',
};

// 底图兜底：OpenFreeMap 拉不到时依次退到 CARTO 栅格、OSM 标准栅格
const RASTER_FALLBACKS: Array<{ name: string; themes: Array<'day' | 'night'>; style: unknown }> = [
  {
    name: 'carto-light',
    themes: ['day'],
    style: {
      version: 8,
      sources: {
        base: {
          type: 'raster',
          tiles: [
            'https://a.basemaps.cartocdn.com/light_all/{z}/{x}/{y}@2x.png',
            'https://b.basemaps.cartocdn.com/light_all/{z}/{x}/{y}@2x.png',
            'https://c.basemaps.cartocdn.com/light_all/{z}/{x}/{y}@2x.png',
          ],
          tileSize: 256,
          maxzoom: 20,
          attribution:
            '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/attributions">CARTO</a>',
        },
      },
      layers: [
        { id: 'bg', type: 'background', paint: { 'background-color': '#e9e7e2' } },
        { id: 'base', type: 'raster', source: 'base' },
      ],
    },
  },
  {
    name: 'carto-dark',
    themes: ['night'],
    style: {
      version: 8,
      sources: {
        base: {
          type: 'raster',
          tiles: [
            'https://a.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png',
            'https://b.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png',
            'https://c.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png',
          ],
          tileSize: 256,
          maxzoom: 20,
          attribution:
            '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/attributions">CARTO</a>',
        },
      },
      layers: [
        { id: 'bg', type: 'background', paint: { 'background-color': '#0b0f16' } },
        { id: 'base', type: 'raster', source: 'base' },
      ],
    },
  },
  {
    name: 'osm',
    themes: ['day', 'night'],
    style: {
      version: 8,
      sources: {
        base: {
          type: 'raster',
          tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
          tileSize: 256,
          maxzoom: 19,
          attribution:
            '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
        },
      },
      layers: [
        { id: 'bg', type: 'background', paint: { 'background-color': '#f2efe9' } },
        { id: 'base', type: 'raster', source: 'base' },
      ],
    },
  },
];

const LINE_LAYOUT = { 'line-cap': 'round', 'line-join': 'round' };

// 我们自己绘制的图层（线路、站点、半径圆、选中高亮）——隐藏底图时不能被一起关掉
const OWN_LAYER_IDS = new Set([
  'area-fill',
  'area-line',
  'sel-casing',
  'sel-line',
  'stops-circle',
  'line-stops',
  'reach-dot',
  'stop-ring',
  'center-halo',
  'center-dot',
]);
const isOwnLayer = (id: string) => OWN_LAYER_IDS.has(id) || id.startsWith('nb-ln');

const ICON_MAP = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6.6 9 4.2l6 2.4L21 4.2v13.2L15 19.8l-6-2.4L3 19.8z"/><path d="M9 4.2v13.2M15 6.6v13.2"/></svg>`;
const ICON_MAP_OFF = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6.6 9 4.2l6 2.4L21 4.2v13.2L15 19.8l-6-2.4L3 19.8z"/><path d="M9 4.2v13.2M15 6.6v13.2"/><path d="M3.6 20.4 20.4 3.6"/></svg>`;

// 面板与地图按钮共用同一套图标
export const BASEMAP_ICONS = { on: ICON_MAP, off: ICON_MAP_OFF };

// 并排的线路：细一点，留出白色描边
const W_BUNDLE = ['interpolate', ['linear'], ['zoom'], 11, 1.2, 14, 1.8, 17, 2.8];
const C_BUNDLE = ['interpolate', ['linear'], ['zoom'], 11, 2.6, 14, 3.4, 17, 4.8];
// 候选线路（下一层可以选的）：比普通线路粗一点，但不会被隐藏
const W_CAND = ['interpolate', ['linear'], ['zoom'], 11, 3.4, 14, 4.6, 17, 6.6];
// 选中的线路：回到真实位置并加粗
const W_SEL = ['interpolate', ['linear'], ['zoom'], 11, 2.8, 14, 4.4, 17, 6.6];
const C_SEL = ['interpolate', ['linear'], ['zoom'], 11, 5.2, 14, 7.2, 17, 10.2];

const emptyFC = () => ({ type: 'FeatureCollection', features: [] as unknown[] });

/** 沿途站点里「在当前范围之外」的标记（画得更小更淡） */
const OUTSIDE = ['==', ['get', 'outside'], 1];

function circleRing(lat: number, lon: number, radiusM: number, steps = 72): LonLat[] {
  const R = 6371008.8;
  const d = radiusM / R;
  const latR = (lat * Math.PI) / 180;
  const lonR = (lon * Math.PI) / 180;
  const ring: LonLat[] = [];
  for (let i = 0; i <= steps; i++) {
    const b = (i / steps) * 2 * Math.PI;
    const lat2 = Math.asin(
      Math.sin(latR) * Math.cos(d) + Math.cos(latR) * Math.sin(d) * Math.cos(b),
    );
    const lon2 =
      lonR +
      Math.atan2(
        Math.sin(b) * Math.sin(d) * Math.cos(latR),
        Math.cos(d) - Math.sin(latR) * Math.sin(lat2),
      );
    ring.push([+((lon2 * 180) / Math.PI).toFixed(6), +((lat2 * 180) / Math.PI).toFixed(6)]);
  }
  return ring;
}

interface Padding {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

function clampPadding(pad: Padding): Padding {
  const w = window.innerWidth;
  const h = window.innerHeight;
  let { left, right, top, bottom } = pad;
  const maxH = w * 0.62;
  if (left + right > maxH) {
    const k = maxH / (left + right);
    left *= k;
    right *= k;
  }
  // 窄屏底部抽屉会盖住大半个视口，取景时允许更大的下边距把圆放进可见地图里
  const maxV = h * (w > 860 ? 0.62 : 0.78);
  if (top + bottom > maxV) {
    const k = maxV / (top + bottom);
    top *= k;
    bottom *= k;
  }
  return {
    left: Math.round(left),
    right: Math.round(right),
    top: Math.round(top),
    bottom: Math.round(bottom),
  };
}

export interface MapHit {
  type: 'line' | 'stop';
  key: string;
}

export interface HoverHit extends MapHit {
  point: { x: number; y: number };
}

export interface MapViewHandlers {
  onLineClick?: (lineKey: string) => void;
  onStopClick?: (stopKey: string) => void;
  onBlankClick?: () => void;
  onPick?: (p: { lat: number; lon: number }) => void;
  onHover?: (hit: HoverHit | null) => void;
  onBasemapChange?: (visible: boolean) => void;
}

export interface MapViewAPI {
  getMap(): any;
  isPicking(): boolean;
  getBakedZoom(): number;
  setBasemapVisible(visible: boolean): void;
  isBasemapVisible(): boolean;
  setTheme(theme: string): void;
  getTheme(): 'day' | 'night';
  getModels(): Model[];
  getLine(key: string): Line | undefined;
  setScene(scene: Scene, opts?: { animate?: boolean; keepZoom?: boolean }): void;
  setModels(models: Array<Model | null | undefined>): void;
  clearModels(): void;
  setCandidates(keys?: Iterable<string> | null): void;
  setSelection(sel?: { lineKeys?: Iterable<string>; stopKeys?: Iterable<string> } | null): void;
  setRadius(radius: number): void;
  setPickMode(on: boolean): void;
  /** 线路号标注开关 */
  setLineLabels(visible: boolean): void;
  isLineLabels(): boolean;
  /** 标注避让的可视区边距（桌面端面板 / 窄屏底部抽屉遮挡的像素） */
  setLabelInsets(insets: { left?: number; top?: number; right?: number; bottom?: number }): void;
  /** N 站可达高亮：站点 key + 最少站数 */
  setReach(items?: Array<{ key: string; steps: number }> | null): void;
  /** 导出当前地图画面为 PNG dataURL（含主题背景与标题 / 署名） */
  exportImage(opts?: { title?: string; attribution?: string }): string | null;
  fit(scene: Scene, animate?: boolean, opts?: { keepZoom?: boolean }): void;
  fitPoints(points: Array<{ lat: number; lon: number }>, opts?: { maxZoom?: number }): void;
}

export function createMapView(container: HTMLElement, handlers: MapViewHandlers = {}): MapViewAPI {
  const initialTheme = document.documentElement?.dataset?.theme === 'day' ? 'day' : 'night';
  const state: {
    scene: Scene | null;
    model: Model | null;
    models: Model[];
    byKey: Map<string, Line>;
    selection: { lineKeys: Set<string>; stopKeys: Set<string> };
    candidates: Set<string>;
    pickMode: boolean;
    entries: Array<{ key: string; srcId: string; casId: string; lnId: string }>;
    bakedZoom: number;
    basemapVisible: boolean;
    baseVis: Map<string, string>;
    theme: 'day' | 'night';
    lineLabels: boolean;
    reach: Array<{ key: string; steps: number }>;
    labelInsets: { left: number; top: number; right: number; bottom: number };
  } = {
    scene: null,
    model: null, // 最近一次查询的模型（面板列表用）
    models: [], // 当前显示的模型列表（由调用方根据初始点 + 选择栈推导，整体设置）
    byKey: new Map(),
    selection: { lineKeys: new Set(), stopKeys: new Set() }, // 多级选择栈里的线路 / 站点
    candidates: new Set(), // 下一层可选项（比如选中站点后服务该站的线路）
    pickMode: false,
    entries: [], // 每条线路的图层：{ key, srcId, casId, lnId }
    bakedZoom: NaN, // renderSegments 是按这个缩放级别烘焙的像素→米换算
    basemapVisible: true, // 底图是否显示
    baseVis: new Map(), // 隐藏底图前各图层原本的 visibility / 背景色，展开时还原
    theme: initialTheme, // 当前主题：白天 / 夜间
    lineLabels: true, // 地图上是否显示线路号标注（碰撞避让）
    reach: [], // N 站可达高亮站点
    labelInsets: { left: 0, top: 0, right: 0, bottom: 0 }, // 标注避让时排除的面板 / 抽屉区域
  };
  let styleReady = false;
  let fallbackIndex = 0;
  let fallbackTimer = 0;

  const map = new maplibregl.Map({
    container,
    style: STYLE_URLS[state.theme],
    center: [102.713, 25.0365],
    zoom: 14.4,
    minZoom: 3,
    maxZoom: 19,
    attributionControl: { compact: true },
    dragRotate: false,
    pitchWithRotate: false,
    touchPitch: false,
    // 导出 PNG 时需要直接读取画布内容（WebGL 默认在绘制后清空缓冲）
    preserveDrawingBuffer: true,
  });
  map.touchZoomRotate?.disableRotation?.();
  map.keyboard?.disableRotation?.();
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
  map.addControl(new maplibregl.ScaleControl({ unit: 'metric', maxWidth: 110 }), 'bottom-right');

  /* ---------------- 底图开关 ---------------- */

  /**
   * 隐藏底图：把样式里所有「非我们绘制」的图层（含背景层）设为不可见。
   * 画布本身是透明的，于是容器上那张「深蓝灰 + 极淡网格」的背景透上来，
   * 屏幕上只剩公交线网、半径圆和站点，像一张地铁线路图；
   * 隐藏期间底图瓦片也不再请求，恢复显示时会重新拉取。
   */
  function applyBasemapVisibility(): void {
    if (!styleReady) return;
    const visible = state.basemapVisible;
    const layers = (map.getStyle?.()?.layers || []) as Array<{
      id: string;
      layout?: { visibility?: string };
    }>;
    for (const layer of layers) {
      const id = layer.id;
      if (isOwnLayer(id)) continue;
      if (!visible) {
        if (!state.baseVis.has(id)) {
          state.baseVis.set(id, layer.layout?.visibility || 'visible');
        }
        if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', 'none');
      } else {
        const orig = state.baseVis.get(id);
        if (orig && map.getLayer(id)) map.setLayoutProperty(id, 'visibility', orig);
        state.baseVis.delete(id);
      }
    }
    container.classList.toggle('basemap-off', !visible);
  }

  const basemapBtn = document.createElement('button');
  // maplibregl-ctrl 让角标容器把指针事件交给我们（角标容器本身是 pointer-events:none）
  basemapBtn.className = 'nb-basemap-btn maplibregl-ctrl';
  basemapBtn.type = 'button';

  function updateBasemapButton(): void {
    const visible = state.basemapVisible;
    basemapBtn.innerHTML = visible ? ICON_MAP : ICON_MAP_OFF;
    basemapBtn.title = visible ? '隐藏底图，只看线路' : '显示底图';
    basemapBtn.setAttribute('aria-label', basemapBtn.title);
    basemapBtn.setAttribute('aria-pressed', visible ? 'true' : 'false');
    basemapBtn.classList.toggle('is-off', !visible);
  }

  basemapBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    setBasemapVisible(!state.basemapVisible);
  });

  map.addControl(
    {
      onAdd: () => basemapBtn,
      onRemove: () => basemapBtn.remove(),
    },
    'top-right',
  );
  updateBasemapButton();

  /* ---------------- 昼夜主题 ---------------- */

  /**
   * 主题相关的绘制配色。
   * 白天底图偏亮，线路描边改成深色（白色描边在浅底上看不出来，并排线路会糊在一起）；
   * 夜间底图偏暗，继续用白色描边，线与线之间才分得开。
   */
  function themePaint(): { casing: string; selCasing: string; centerRing: string } {
    const day = state.theme === 'day';
    return {
      casing: day ? '#16243d' : '#ffffff',
      selCasing: day ? '#16243d' : '#ffffff',
      centerRing: day ? '#16243d' : '#ffffff',
    };
  }

  /** 主题切换后把配色重新刷到已有图层上 */
  function applyThemePaint(): void {
    const p = themePaint();
    const set = (id: string, prop: string, value: unknown) => {
      if (map.getLayer?.(id)) map.setPaintProperty(id, prop, value);
    };
    set('sel-casing', 'line-color', p.selCasing);
    set('center-dot', 'circle-stroke-color', p.centerRing);
    set('reach-dot', 'circle-stroke-color', p.centerRing);
    for (const e of state.entries) set(e.casId, 'line-color', p.casing);
  }

  /** 换底图样式（保留当前视角与数据） */
  function switchBasemapStyle(): void {
    const url = STYLE_URLS[state.theme];
    if (!url) return;
    styleReady = false;
    fallbackIndex = 0;
    try {
      map.setStyle(url);
    } catch (err) {
      console.warn('[map] 切换主题底图失败', err);
      styleReady = true;
      return;
    }
    clearTimeout(fallbackTimer);
    fallbackTimer = window.setTimeout(() => {
      if (!styleReady) tryFallback();
    }, 9000);
  }

  /** 切换昼夜主题：底图、描边、线路配色一起换 */
  function setTheme(theme: string): void {
    const t: 'day' | 'night' = theme === 'day' ? 'day' : 'night';
    if (state.theme === t) return;
    state.theme = t;
    applyThemePaint();
    refreshBundleData(); // 线路颜色按主题微调后重刷
    syncLabelDom();
    switchBasemapStyle();
  }

  // 主题控制器（theme.ts）派发的全局事件
  document.addEventListener('themechange', (e) => {
    const resolved = (e as CustomEvent<{ resolved?: string }>).detail?.resolved;
    if (resolved) setTheme(resolved);
  });

  /* ---------------- 底图兜底 ---------------- */

  function tryFallback(): void {
    const list = RASTER_FALLBACKS.filter((f) => f.themes.includes(state.theme));
    if (fallbackIndex >= list.length) return;
    const fb = list[fallbackIndex++];
    console.warn(`[map] 底图样式不可用，切换到兜底底图：${fb.name}`);
    styleReady = false;
    try {
      map.setStyle(fb.style);
    } catch (err) {
      console.warn('[map] setStyle 失败', err);
    }
    clearTimeout(fallbackTimer);
    fallbackTimer = window.setTimeout(() => {
      if (!styleReady) tryFallback();
    }, 12000);
  }

  map.on('style.load', () => {
    styleReady = true;
    clearTimeout(fallbackTimer);
    // 样式还没加载完时用户就缩放/切了底图的话，这里按当前 zoom 补一次烘焙
    maybeRebake();
    ensureOverlay();
    syncBundleLayers();
    applyThemePaint();
    pushScene();
    pushStops();
    pushReach();
    applySelection();
    syncLabelDom();
    // 换底图样式（兜底切换 / 主题切换）后要重新按当前开关状态处理一次
    state.baseVis.clear();
    applyBasemapVisibility();
    updateBasemapButton();
  });

  // 集束几何里的并排间距 / 集束区 / 绕行半径都按“屏幕像素 → 米”换算；视角停稳后缩放偏差超过 0.2 级就重烘焙
  //（zoomend 与 moveend 都监听：缩放的停在一般由 zoomend 通知，惯性/动画被打断时 moveend 兜底）
  function maybeRebake(): void {
    if (!state.models.length) return;
    const z = map.getZoom();
    if (Number.isFinite(state.bakedZoom) && Math.abs(z - state.bakedZoom) < 0.2) return;
    state.bakedZoom = z;
    for (const model of state.models) bundleModel(model, z);
    if (styleReady) {
      refreshBundleData();
      scheduleLabelLayout();
    }
  }
  map.on('zoomend', maybeRebake);
  map.on('moveend', maybeRebake);

  map.on('error', (e: any) => {
    const msg = String(e?.error?.message || '');
    // 样式/表达式错误会被 MapLibre 静默忽略（图层根本没建），这里留个日志便于排查
    if (/style|layer|paint|expression|source/i.test(msg)) console.warn('[map] style 错误：', msg);
    if (styleReady) return;
    if (/style|fetch|AJAX|404|403|Failed/i.test(msg)) {
      clearTimeout(fallbackTimer);
      fallbackTimer = window.setTimeout(() => {
        if (!styleReady) tryFallback();
      }, 1200);
    }
  });

  fallbackTimer = window.setTimeout(() => {
    if (!styleReady) tryFallback();
  }, 9000);

  /* ---------------- 固定图层（半径 / 选中线 / 站点 / 中心点） ---------------- */

  function ensureOverlay(): void {
    if (typeof map.getSource !== 'function') return;
    const addSource = (id: string, def: unknown) => {
      if (!map.getSource(id)) map.addSource(id, def);
    };
    addSource('area', { type: 'geojson', data: emptyFC() });
    addSource('route-sel', { type: 'geojson', data: emptyFC() });
    addSource('stops', { type: 'geojson', data: emptyFC() });
    addSource('line-stops', { type: 'geojson', data: emptyFC() });
    addSource('stop-ring', { type: 'geojson', data: emptyFC() });
    addSource('center', { type: 'geojson', data: emptyFC() });
    addSource('reach', { type: 'geojson', data: emptyFC() });

    const addLayer = (def: unknown, beforeId?: string) => {
      const id = (def as { id: string }).id;
      if (map.getLayer(id)) return;
      if (beforeId && map.getLayer(beforeId)) map.addLayer(def, beforeId);
      else map.addLayer(def);
    };

    addLayer({
      id: 'area-fill',
      type: 'fill',
      source: 'area',
      paint: { 'fill-color': ACCENT, 'fill-opacity': 0.05 },
    });
    addLayer({
      id: 'area-line',
      type: 'line',
      source: 'area',
      paint: {
        'line-color': ACCENT,
        'line-opacity': 0.55,
        'line-width': 1.3,
        'line-dasharray': [2.5, 2.5],
      },
    });
    // 并排线路（按需增删）插在 sel-casing 之前
    addLayer({
      id: 'sel-casing',
      type: 'line',
      source: 'route-sel',
      layout: LINE_LAYOUT,
      paint: { 'line-color': themePaint().selCasing, 'line-opacity': 0.96, 'line-width': C_SEL },
    });
    addLayer({
      id: 'sel-line',
      type: 'line',
      source: 'route-sel',
      layout: LINE_LAYOUT,
      paint: { 'line-color': ['get', 'color'], 'line-opacity': 1, 'line-width': W_SEL },
    });
    // N 站可达的站点：橙色小圆点，垫在普通站点圆点下面（半径外的可达站也能直接看到、点到）
    addLayer(
      {
        id: 'reach-dot',
        type: 'circle',
        source: 'reach',
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, 4.6, 14, 6.8, 17, 9],
          'circle-color': ACCENT,
          'circle-opacity': 0.92,
          'circle-stroke-color': themePaint().centerRing,
          'circle-stroke-width': 1.6,
          'circle-stroke-opacity': 0.95,
        },
      },
      'stops-circle',
    );
    addLayer({
      id: 'stops-circle',
      type: 'circle',
      source: 'stops',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, 2.4, 14, 3.6, 17, 5.4],
        'circle-color': '#ffffff',
        'circle-stroke-color': '#33415c',
        'circle-stroke-width': 1.4,
        'circle-opacity': 1,
        'circle-stroke-opacity': 1,
      },
    });
    addLayer({
      id: 'line-stops',
      type: 'circle',
      source: 'line-stops',
      paint: {
        // 注意：一个表达式里只能用一处 zoom 插值，所以半径用「单插值 + case」写
        'circle-radius': [
          'interpolate',
          ['linear'],
          ['zoom'],
          11,
          ['case', OUTSIDE, 2.6, 4],
          14,
          ['case', OUTSIDE, 3.6, 5.4],
          17,
          ['case', OUTSIDE, 5, 7.4],
        ],
        'circle-color': '#ffffff',
        'circle-opacity': ['case', OUTSIDE, 0.75, 1],
        'circle-stroke-color': ['case', OUTSIDE, '#7c8aa3', '#0f172a'],
        'circle-stroke-width': ['case', OUTSIDE, 1.4, 2],
      },
    });
    addLayer({
      id: 'stop-ring',
      type: 'circle',
      source: 'stop-ring',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, 8, 14, 10, 17, 13],
        'circle-color': ACCENT,
        'circle-opacity': 0.18,
        'circle-stroke-color': ACCENT,
        'circle-stroke-width': 2.5,
        'circle-stroke-opacity': 1,
      },
    });
    addLayer({
      id: 'center-halo',
      type: 'circle',
      source: 'center',
      paint: { 'circle-radius': 16, 'circle-color': ACCENT, 'circle-opacity': 0.16 },
    });
    addLayer({
      id: 'center-dot',
      type: 'circle',
      source: 'center',
      paint: {
        'circle-radius': 5.5,
        'circle-color': ACCENT,
        'circle-stroke-color': themePaint().centerRing,
        'circle-stroke-width': 2,
      },
    });
  }

  /* ---------------- 每条线路一个源 + 图层 ---------------- */

  /** 线路最终画出来的几何：集束后的 renderSegments；还没烘焙时退回原始 segments */
  const lineRenderSegments = (line: Line): LonLat[][] =>
    Array.isArray(line.renderSegments) ? line.renderSegments : line.segments;

  function lineFeatures(line: Line): unknown[] {
    // 浅色底图上同一套配色要压暗一点才看得清（colors.ts 里按主题微调）
    const color = adaptColorForTheme(line.color, state.theme);
    return lineRenderSegments(line).map((seg) => ({
      type: 'Feature',
      properties: { lineKey: line.key, color },
      geometry: { type: 'LineString', coordinates: seg },
    }));
  }

  function removeBundleLayers(): void {
    for (const e of state.entries) {
      if (map.getLayer(e.lnId)) map.removeLayer(e.lnId);
      if (map.getLayer(e.casId)) map.removeLayer(e.casId);
      if (map.getSource(e.srcId)) map.removeSource(e.srcId);
    }
    state.entries = [];
  }

  function syncBundleLayers(): void {
    removeBundleLayers();
    if (!state.models.length || !map.getLayer?.('sel-casing')) return;
    const allLines = state.models.flatMap((m) => m.lines);
    allLines.forEach((line, i) => {
      if (!lineRenderSegments(line).length) return;
      const srcId = `nb-ln-src-${i}`;
      const casId = `nb-ln-cas-${i}`;
      const lnId = `nb-ln-${i}`;
      map.addSource(srcId, {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: lineFeatures(line) },
      });
      map.addLayer(
        {
          id: casId,
          type: 'line',
          source: srcId,
          layout: LINE_LAYOUT,
          paint: {
            'line-color': themePaint().casing,
            'line-opacity': 0.86,
            'line-width': C_BUNDLE,
          },
        },
        'sel-casing',
      );
      map.addLayer(
        {
          id: lnId,
          type: 'line',
          source: srcId,
          layout: LINE_LAYOUT,
          paint: {
            'line-color': line.color,
            'line-opacity': 0.95,
            'line-width': W_BUNDLE,
          },
        },
        'sel-casing',
      );
      state.entries.push({ key: line.key, srcId, casId, lnId });
    });
  }

  /** 缩放重烘焙后只替换各线路源的数据（不重建图层） */
  function refreshBundleData(): void {
    for (const e of state.entries) {
      const line = state.byKey.get(e.key);
      const src = map.getSource(e.srcId);
      if (line && src) src.setData({ type: 'FeatureCollection', features: lineFeatures(line) });
    }
    if (state.selection.lineKeys.size) applySelection();
  }

  /* ---------------- 数据 → GeoJSON ---------------- */

  interface StopLike {
    key: string;
    lon: number;
    lat: number;
    inRadius?: boolean;
  }

  function stopFeature(stop: StopLike) {
    return {
      type: 'Feature',
      properties: { stopKey: stop.key },
      geometry: { type: 'Point', coordinates: [stop.lon, stop.lat] },
    };
  }

  /** 沿途站点（含半径外）：outside=1 表示在当前范围之外，画得更小更淡 */
  function alongStopFeature(st: StopLike) {
    return {
      type: 'Feature',
      properties: { stopKey: st.key, outside: st.inRadius ? 0 : 1 },
      geometry: { type: 'Point', coordinates: [st.lon, st.lat] },
    };
  }

  function pushScene(): void {
    const src = map.getSource?.('area');
    if (!src) return;
    const sc = state.scene;
    if (!sc) {
      src.setData(emptyFC());
      map.getSource('center')?.setData(emptyFC());
      return;
    }
    src.setData({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {},
          geometry: { type: 'Polygon', coordinates: [circleRing(sc.lat, sc.lon, sc.radius)] },
        },
      ],
    });
    map.getSource('center')?.setData({
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [sc.lon, sc.lat] } },
      ],
    });
  }

  function pushStops(): void {
    const src = map.getSource?.('stops');
    if (!src) return;
    const feats: unknown[] = [];
    const seen = new Set<string>();
    for (const m of state.models) {
      for (const s of m.stops) {
        if (seen.has(s.key)) continue;
        seen.add(s.key);
        feats.push(stopFeature(s));
      }
    }
    src.setData({ type: 'FeatureCollection', features: feats });
  }

  /** N 站可达高亮：从当前模型里找站点坐标，写成 GeoJSON 点 */
  function pushReach(): void {
    const src = map.getSource?.('reach');
    if (!src) return;
    const features: unknown[] = [];
    const seen = new Set<string>();
    for (const item of state.reach) {
      if (!item || seen.has(item.key)) continue;
      const st = findStop(item.key);
      if (!st) continue;
      seen.add(item.key);
      features.push({
        type: 'Feature',
        properties: { stopKey: item.key, steps: item.steps },
        geometry: { type: 'Point', coordinates: [st.lon, st.lat] },
      });
    }
    src.setData({ type: 'FeatureCollection', features });
  }

  /** 供导出画面用的圆角矩形路径 */
  function roundRectPath(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
  ): void {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
    ctx.lineTo(x + rr, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
    ctx.lineTo(x, y + rr);
    ctx.quadraticCurveTo(x, y, x + rr, y);
    ctx.closePath();
  }

  function clearSelectionSources(): void {
    map.getSource?.('route-sel')?.setData(emptyFC());
    map.getSource?.('line-stops')?.setData(emptyFC());
    map.getSource?.('stop-ring')?.setData(emptyFC());
  }

  function applyEmphasis(): void {
    if (!map.getLayer?.('sel-casing')) return;
    // 其它线路保持原样：不再压暗，选中的线路由 sel-line 图层加粗叠加在上面
    for (const e of state.entries) {
      const cand = state.candidates.has(e.key);
      map.setPaintProperty(e.lnId, 'line-opacity', 0.95);
      map.setPaintProperty(e.lnId, 'line-width', cand ? W_CAND : W_BUNDLE);
      map.setPaintProperty(e.casId, 'line-opacity', cand ? 0.9 : 0.86);
    }

    // 选中线路上的站保持醒目，其余略微弱化（不隐藏）
    const keep = new Set<string>();
    for (const key of state.selection.lineKeys) {
      const line = state.byKey.get(key);
      if (!line) continue;
      for (const sk of line.stopKeys) keep.add(sk);
    }
    for (const key of state.selection.stopKeys) keep.add(key);
    const expr = keep.size
      ? ['case', ['in', ['get', 'stopKey'], ['literal', [...keep]]], 1, 0.45]
      : 1;
    if (map.getLayer('stops-circle')) map.setPaintProperty('stops-circle', 'circle-opacity', expr);
  }

  function applySelection(): void {
    if (!map.getSource?.('route-sel')) return;
    const lineKeys = [...state.selection.lineKeys];
    const stopKeys = [...state.selection.stopKeys];
    if (!state.models.length) {
      pushStops();
      clearSelectionSources();
      applyEmphasis();
      return;
    }
    // 选中的线路可能来自不同区域（当前显示多片区域），统一从合并索引里取
    const selLines = lineKeys.map((k) => state.byKey.get(k)).filter((l): l is Line => Boolean(l));

    // 选中的线路叠加画在一起（各走各的颜色）
    map.getSource('route-sel').setData({
      type: 'FeatureCollection',
      features: selLines.flatMap((l) => lineFeatures(l)),
    });

    // 选中线路上的停靠点：半径内的 + 沿途的（范围外的画得更小更淡）
    // 只画落在已绘制轨迹上的：驶入侧那一段本来就不画，画出来会变成脱离线路的孤点
    const stopKeySet = new Set<string>();
    const alongStops: AlongStop[] = [];
    for (const l of selLines) {
      for (const k of l.stopKeys) stopKeySet.add(k);
      for (const d of l.dirs) {
        for (const st of d.allStops || []) {
          if (st.drawn === false || stopKeySet.has(st.key)) continue;
          stopKeySet.add(st.key);
          alongStops.push(st);
        }
      }
    }
    const inRadiusStops: Stop[] = [];
    const seenStops = new Set<string>();
    for (const m of state.models) {
      for (const st of m.stops) {
        if (!stopKeySet.has(st.key) || seenStops.has(st.key)) continue;
        seenStops.add(st.key);
        inRadiusStops.push(st);
      }
    }
    map.getSource('line-stops').setData({
      type: 'FeatureCollection',
      features: [...inRadiusStops.map(stopFeature), ...alongStops.map(alongStopFeature)],
    });

    // 选中的站点画高亮圈（可能有多级）
    const ringStops = stopKeys
      .map((k) => findStop(k))
      .filter((s): s is Stop | AlongStop => s !== null);
    map.getSource('stop-ring').setData({
      type: 'FeatureCollection',
      features: ringStops.map((st) => stopFeature(st)),
    });
    applyEmphasis();
  }

  /** 在所有区域里找站点：先查范围内，再查沿途站点（含半径外） */
  function findStop(key: string): Stop | AlongStop | null {
    for (const model of state.models) {
      const inRadius = model.stops.find((s) => s.key === key);
      if (inRadius) return inRadius;
    }
    for (const model of state.models) {
      for (const line of model.lines) {
        for (const d of line.dirs) {
          for (const st of d.allStops || []) {
            if (st.key === key) return st;
          }
        }
      }
    }
    return null;
  }

  /* ---------------- 命中检测（考虑微偏移，按屏幕像素距离找最近） ---------------- */

  function nearestStopHit(point: { x: number; y: number }): string | null {
    const layers = ['reach-dot', 'line-stops', 'stop-ring', 'stops-circle'].filter((id) => map.getLayer(id));
    if (!layers.length) return null;
    const pad = 6;
    const feats = map.queryRenderedFeatures(
      [
        [point.x - pad, point.y - pad],
        [point.x + pad, point.y + pad],
      ],
      { layers },
    ) as Array<{ properties?: { stopKey?: string } }>;
    for (const f of feats) {
      const k = f.properties?.stopKey;
      if (k) return k;
    }
    return null;
  }

  const bboxCache = new WeakMap<object, number[][]>();
  function lineBoxes(segs: LonLat[][]): number[][] {
    let boxes = bboxCache.get(segs);
    if (!boxes) {
      boxes = segs.map((seg) => {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const p of seg) {
          if (p[0] < minX) minX = p[0];
          if (p[0] > maxX) maxX = p[0];
          if (p[1] < minY) minY = p[1];
          if (p[1] > maxY) maxY = p[1];
        }
        return [minX, minY, maxX, maxY];
      });
      bboxCache.set(segs, boxes);
    }
    return boxes;
  }

  function distToEntry(point: { x: number; y: number }, entry: { key: string }): number {
    const line = state.byKey.get(entry.key);
    if (!line) return Infinity;
    const segs = lineRenderSegments(line);
    const px = point.x;
    const py = point.y;
    // 粗筛：把光标反投影回经纬度，只对附近容差内的路段做逐点投影（集束/偏移已烘焙进几何）
    const ll = map.unproject([px, py]) as { lng: number; lat: number };
    const tolDeg = ((24 / (512 * 2 ** map.getZoom())) * 360) * 2;
    const boxes = lineBoxes(segs);
    let best = Infinity;
    for (let s = 0; s < segs.length; s++) {
      const b = boxes[s];
      if (
        ll.lng < b[0] - tolDeg ||
        ll.lng > b[2] + tolDeg ||
        ll.lat < b[1] - tolDeg ||
        ll.lat > b[3] + tolDeg
      ) {
        continue;
      }
      const seg = segs[s];
      let prevX = 0;
      let prevY = 0;
      let hasPrev = false;
      for (let i = 0; i < seg.length; i++) {
        const p = map.project(seg[i]) as { x: number; y: number };
        const x = p.x;
        const y = p.y;
        if (hasPrev) {
          const dx = x - prevX;
          const dy = y - prevY;
          const len2 = dx * dx + dy * dy;
          let t = len2 > 0 ? ((px - prevX) * dx + (py - prevY) * dy) / len2 : 0;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const d = Math.hypot(px - (prevX + t * dx), py - (prevY + t * dy));
          if (d < best) best = d;
        }
        prevX = x;
        prevY = y;
        hasPrev = true;
      }
    }
    return best;
  }

  function nearestLineHit(point: { x: number; y: number }): string | null {
    if (!state.entries.length) return null;
    const layers = ['sel-line', ...state.entries.map((e) => e.lnId)].filter((id) => map.getLayer(id));
    if (!layers.length) return null;
    const r = 9;
    const feats = map.queryRenderedFeatures(
      [
        [point.x - r, point.y - r],
        [point.x + r, point.y + r],
      ],
      { layers },
    ) as Array<{ properties?: { lineKey?: string } }>;
    if (!feats.length) return null;
    const keys = new Set<string>();
    for (const f of feats) {
      const k = f.properties?.lineKey;
      if (k) keys.add(k);
    }
    let bestKey: string | null = null;
    let bestD = Infinity;
    for (const e of state.entries) {
      if (!keys.has(e.key)) continue;
      const d = distToEntry(point, e);
      if (d < bestD) {
        bestD = d;
        bestKey = e.key;
      }
    }
    return bestD <= 7 ? bestKey : null;
  }

  function hitAt(point: { x: number; y: number }): MapHit | null {
    const stopKey = nearestStopHit(point);
    if (stopKey) return { type: 'stop', key: stopKey };
    const lineKey = nearestLineHit(point);
    if (lineKey) return { type: 'line', key: lineKey };
    return null;
  }

  /* ---------------- 线路号标注（DOM 浮层：碰撞避让、可点击选中） ---------------- */

  const labelLayer = document.createElement('div');
  labelLayer.className = 'nb-labels';
  labelLayer.setAttribute('aria-hidden', 'true');
  container.appendChild(labelLayer);

  interface LabelItem {
    key: string;
    line: Line;
    el: HTMLButtonElement;
    w: number;
    h: number;
    order: number;
  }

  let labelItems: LabelItem[] = [];
  let labelFrame = 0;

  /**
   * 线路在当前视野内的可见折线（屏幕坐标，按标注尺寸内缩裁剪），
   * 从中点向两侧按固定步长取候选落点：靠中间的优先，重叠时沿线路挪开
   */
  function labelCandidates(
    segs: LonLat[][],
    bounds: { x0: number; y0: number; x1: number; y1: number },
    hw: number,
    hh: number,
  ): Array<[number, number]> {
    const minX = bounds.x0 + hw + 6;
    const maxX = bounds.x1 - hw - 6;
    const minY = bounds.y0 + hh + 6;
    const maxY = bounds.y1 - hh - 6;
    if (maxX <= minX || maxY <= minY) return [];
    const pieces: Array<[number, number, number, number, number]> = [];
    let total = 0;
    for (const seg of segs) {
      let px = 0;
      let py = 0;
      let has = false;
      for (const c of seg) {
        const p = map.project(c) as { x: number; y: number };
        if (!has) {
          px = p.x;
          py = p.y;
          has = true;
          continue;
        }
        const dx = p.x - px;
        const dy = p.y - py;
        let ok = true;
        let t0 = 0;
        let t1 = 1;
        const edges: Array<[number, number]> = [
          [-dx, px - minX],
          [dx, maxX - px],
          [-dy, py - minY],
          [dy, maxY - py],
        ];
        for (const [pp, qq] of edges) {
          if (pp === 0) {
            if (qq < 0) {
              ok = false;
              break;
            }
            continue;
          }
          const r = qq / pp;
          if (pp < 0) {
            if (r > t1) {
              ok = false;
              break;
            }
            if (r > t0) t0 = r;
          } else {
            if (r < t0) {
              ok = false;
              break;
            }
            if (r < t1) t1 = r;
          }
        }
        if (ok && t1 > t0) {
          const x0 = px + dx * t0;
          const y0 = py + dy * t0;
          const x1 = px + dx * t1;
          const y1 = py + dy * t1;
          const len = Math.hypot(x1 - x0, y1 - y0);
          if (len > 0.01) {
            pieces.push([x0, y0, x1, y1, len]);
            total += len;
          }
        }
        px = p.x;
        py = p.y;
      }
    }
    if (total <= 0) return [];
    const STEP = 26;
    const half = total / 2;
    const targets: number[] = [half];
    for (let d = STEP; d <= half + STEP && targets.length < 64; d += STEP) {
      if (half - d >= 0) targets.push(half - d);
      if (half + d <= total) targets.push(half + d);
    }
    const out: Array<[number, number]> = [];
    let acc = 0;
    let pi = 0;
    for (const target of targets) {
      while (pi < pieces.length - 1 && acc + pieces[pi][4] < target) {
        acc += pieces[pi][4];
        pi++;
      }
      const pc = pieces[pi];
      const t = pc[4] > 0 ? Math.max(0, Math.min(1, (target - acc) / pc[4])) : 0;
      out.push([pc[0] + (pc[2] - pc[0]) * t, pc[1] + (pc[3] - pc[1]) * t]);
    }
    return out;
  }

  /** 重建标注元素：选中 / 候选线路的标签优先放置，其余按编号自然序贪心避让 */
  function syncLabelDom(): void {
    if (labelFrame) {
      cancelAnimationFrame(labelFrame);
      labelFrame = 0;
    }
    labelLayer.classList.toggle('is-off', !state.lineLabels);
    labelLayer.classList.toggle('is-picking', state.pickMode);
    if (!state.lineLabels) {
      labelItems = [];
      labelLayer.replaceChildren();
      return;
    }
    const lines = new Map<string, Line>();
    for (const m of state.models) for (const l of m.lines) if (!lines.has(l.key)) lines.set(l.key, l);
    const prio = (l: Line): number =>
      state.selection.lineKeys.has(l.key) ? 0 : state.candidates.has(l.key) ? 1 : 2;
    const list = [...lines.values()]
      .filter((l) => lineRenderSegments(l).length > 0)
      .sort(
        (a, b) =>
          prio(a) - prio(b) ||
          a.badge.localeCompare(b.badge, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }) ||
          a.key.localeCompare(b.key),
      );
    labelLayer.replaceChildren();
    labelItems = list.map((line) => {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'nb-line-label';
      // 用 data-label-line 避免和列表行已有的 [data-line] 选择器冲突
      el.dataset.labelLine = line.key;
      el.title = `${line.title} · 点击查看线路`;
      el.tabIndex = -1;
      const dot = document.createElement('i');
      dot.className = 'nb-label-dot';
      dot.style.background = adaptColorForTheme(line.color, state.theme);
      const text = document.createElement('span');
      text.textContent = line.badge;
      el.append(dot, text);
      el.style.visibility = 'hidden';
      el.addEventListener('pointerdown', (e) => e.stopPropagation());
      el.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!state.pickMode) handlers.onLineClick?.(line.key);
      });
      labelLayer.appendChild(el);
      return {
        key: line.key,
        line,
        el,
        w: el.offsetWidth + 4,
        h: el.offsetHeight + 4,
        order: prio(line),
      };
    });
    layoutLabels();
  }

  /** 按当前视野计算每个标注的屏幕位置：沿线路可见部分找不重叠的落点，找不到就先隐藏 */
  function layoutLabels(): void {
    if (!labelItems.length) return;
    if (!styleReady || !state.lineLabels) {
      for (const it of labelItems) it.el.style.display = 'none';
      return;
    }
    const canvas = map.getCanvas();
    const w = canvas.clientWidth || window.innerWidth;
    const h = canvas.clientHeight || window.innerHeight;
    const placed: Array<[number, number, number, number]> = [];
    for (const item of labelItems) {
      const hw = item.w / 2;
      const hh = item.h / 2;
      const bounds = {
        x0: Math.max(0, state.labelInsets.left),
        y0: Math.max(0, state.labelInsets.top),
        x1: w - Math.max(0, state.labelInsets.right),
        y1: h - Math.max(0, state.labelInsets.bottom),
      };
      const cands = labelCandidates(lineRenderSegments(item.line), bounds, hw, hh);
      let pick: [number, number] | null = null;
      for (const cand of cands) {
        const x0 = cand[0] - hw;
        const y0 = cand[1] - hh;
        const x1 = cand[0] + hw;
        const y1 = cand[1] + hh;
        let hit = false;
        for (const r of placed) {
          if (x0 < r[2] && x1 > r[0] && y0 < r[3] && y1 > r[1]) {
            hit = true;
            break;
          }
        }
        if (!hit) {
          pick = cand;
          break;
        }
        // 选中线路的标签始终显示：实在避不开就叠着放
        if (item.order === 0 && !pick) pick = cand;
      }
      if (!pick) {
        item.el.style.display = 'none';
        continue;
      }
      const [px, py] = pick;
      item.el.style.display = '';
      item.el.style.visibility = 'visible';
      item.el.style.transform = `translate3d(${Math.round(px)}px, ${Math.round(py)}px, 0) translate(-50%, -50%)`;
      item.el.classList.toggle('is-selected', state.selection.lineKeys.has(item.key));
      item.el.classList.toggle('is-cand', state.candidates.has(item.key));
      placed.push([px - hw, py - hh, px + hw, py + hh]);
    }
  }

  function scheduleLabelLayout(): void {
    if (labelFrame) return;
    labelFrame = requestAnimationFrame(() => {
      labelFrame = 0;
      layoutLabels();
    });
  }

  map.on('move', scheduleLabelLayout);
  map.on('resize', scheduleLabelLayout);

  /* ---------------- 导出当前画面（合成主题背景 + 标题 / 署名） ---------------- */

  function exportImage({ title = '', attribution = '' }: { title?: string; attribution?: string } = {}): string | null {
    try {
      const src = map.getCanvas();
      if (!src || !src.width || !src.height) return null;
      const out = document.createElement('canvas');
      out.width = src.width;
      out.height = src.height;
      const ctx = out.getContext('2d');
      if (!ctx) return null;
      const day = state.theme === 'day';
      ctx.fillStyle = day ? '#e8edf3' : '#0c0f14';
      ctx.fillRect(0, 0, out.width, out.height);
      ctx.drawImage(src, 0, 0);
      const dpr = out.width / Math.max(1, src.clientWidth || out.width);
      const pad = 14 * dpr;
      const fontStack = '"Inter", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif';
      ctx.textBaseline = 'middle';
      if (title) {
        ctx.font = `700 ${13 * dpr}px ${fontStack}`;
        const tw = ctx.measureText(title).width;
        const th = 28 * dpr;
        ctx.fillStyle = day ? 'rgba(255,255,255,0.9)' : 'rgba(12,15,20,0.8)';
        roundRectPath(ctx, pad, pad, tw + 22 * dpr, th, 9 * dpr);
        ctx.fill();
        ctx.fillStyle = day ? '#16202e' : '#eef2f8';
        ctx.fillText(title, pad + 11 * dpr, pad + th / 2 + 0.5 * dpr);
      }
      if (attribution) {
        ctx.font = `500 ${11 * dpr}px ${fontStack}`;
        const aw = ctx.measureText(attribution).width;
        const ah = 24 * dpr;
        const ax = pad;
        const ay = out.height - pad - ah;
        ctx.fillStyle = day ? 'rgba(255,255,255,0.88)' : 'rgba(12,15,20,0.8)';
        roundRectPath(ctx, ax, ay, aw + 18 * dpr, ah, 7 * dpr);
        ctx.fill();
        ctx.fillStyle = day ? '#33415c' : '#c7d2e2';
        ctx.fillText(attribution, ax + 9 * dpr, ay + ah / 2 + 0.5 * dpr);
      }
      return out.toDataURL('image/png');
    } catch (err) {
      console.warn('[map] 导出画面失败', err);
      return null;
    }
  }

  /* ---------------- 事件 ---------------- */

  let lastHoverId = '';
  let hovering = false;

  function emitHover(point: { x: number; y: number }): void {
    if (state.pickMode) return;
    const hit = hitAt(point);
    const id = hit ? `${hit.type}:${hit.key}` : '';
    if (!hit) {
      if (hovering) {
        hovering = false;
        lastHoverId = '';
        map.getCanvas().style.cursor = '';
        handlers.onHover?.(null);
      }
      return;
    }
    hovering = true;
    lastHoverId = id;
    map.getCanvas().style.cursor = 'pointer';
    handlers.onHover?.({ ...hit, point: { x: point.x, y: point.y } });
  }

  function clearHover(): void {
    if (!hovering) return;
    hovering = false;
    lastHoverId = '';
    if (!state.pickMode) map.getCanvas().style.cursor = '';
    handlers.onHover?.(null);
  }

  map.on('mousemove', (e: any) => {
    if (state.pickMode) return;
    if (e.originalEvent?.buttons) {
      clearHover();
      return;
    }
    emitHover(e.point);
  });
  map.on('mouseout', () => clearHover());
  map.getCanvas().addEventListener('mouseleave', clearHover);

  map.on('click', (e: any) => {
    if (state.pickMode) {
      handlers.onPick?.({ lat: e.lngLat.lat, lon: e.lngLat.lng });
      return;
    }
    const hit = hitAt(e.point);
    if (hit?.type === 'stop') handlers.onStopClick?.(hit.key);
    else if (hit?.type === 'line') handlers.onLineClick?.(hit.key);
    else handlers.onBlankClick?.();
  });

  /* ---------------- 视角 ---------------- */

  function uiPadding(): Padding {
    const wide = window.innerWidth > 860;
    const rect = document.getElementById('panel')?.getBoundingClientRect();
    if (wide && rect && rect.width > 0) {
      return clampPadding({ left: rect.right + 28, right: 56, top: 44, bottom: 44 });
    }
    const bottom = rect && rect.height > 0 ? window.innerHeight - rect.top + 20 : 220;
    return clampPadding({ left: 28, right: 28, top: 40, bottom });
  }

  function fit(scene: Scene, animate = true, { keepZoom = false }: { keepZoom?: boolean } = {}): void {
    if (!scene) return;
    const { lat, lon, radius } = scene;
    if (keepZoom) {
      // 只平移、不动缩放：连续选择时画面不抖
      map.easeTo({
        center: [lon, lat],
        zoom: map.getZoom(),
        duration: animate ? 420 : 0,
        essential: true,
      });
      return;
    }
    const dLat = radius / 111320;
    const dLon = radius / (111320 * Math.max(0.2, Math.cos((lat * Math.PI) / 180)));
    map.fitBounds(
      [
        [lon - dLon, lat - dLat],
        [lon + dLon, lat + dLat],
      ],
      {
        padding: uiPadding(),
        maxZoom: 16.5,
        duration: animate ? 650 : 0,
        essential: true,
      },
    );
  }

  /** 缩放到给定的一批点（用于「在地图上查看全程站点」） */
  function fitPoints(
    points: Array<{ lon: number; lat: number }>,
    { maxZoom = 16.5 }: { maxZoom?: number } = {},
  ): void {
    const pts = (points || []).filter((p) => Number.isFinite(p.lon) && Number.isFinite(p.lat));
    if (pts.length < 2) return;
    const b = new maplibregl.LngLatBounds();
    for (const p of pts) b.extend([p.lon, p.lat]);
    map.fitBounds(b, {
      padding: clampPadding({ left: 48, right: 48, top: 48, bottom: 48 }),
      maxZoom,
      duration: 650,
      essential: true,
    });
  }

  /* ---------------- 对外 API ---------------- */

  /** 显示/隐藏底图 */
  function setBasemapVisible(visible: boolean): void {
    state.basemapVisible = !!visible;
    applyBasemapVisibility();
    updateBasemapButton();
    handlers.onBasemapChange?.(state.basemapVisible);
  }

  const api: MapViewAPI = {
    getMap: () => map,
    isPicking: () => state.pickMode,
    getBakedZoom: () => state.bakedZoom,
    setBasemapVisible,
    isBasemapVisible: () => state.basemapVisible,
    setTheme,
    getTheme: () => state.theme,
    getModels: () => state.models,
    getLine: (key: string) => state.byKey.get(key),

    /** 切换查询中心/半径：更新圆与中心点并飞到新范围（显示哪些区域由 setModels 决定） */
    setScene(scene: Scene, { animate = true, keepZoom = false } = {}) {
      state.scene = { ...scene };
      if (styleReady) pushScene();
      fit(scene, animate, { keepZoom });
    },

    /**
     * 声明式设置地图上显示的全部区域模型。
     * 调用方每次都传入「根据初始点 + 选择栈推导出的完整列表」，
     * 地图不保存自己的增删历史：列表变短时对应线路与站点自然从图上消失。
     */
    setModels(models) {
      const next = (models || []).filter((m): m is Model => Boolean(m));
      if (next.length === state.models.length && next.every((m, i) => m === state.models[i])) return;
      state.models = next;
      state.model = next[next.length - 1] || null;
      state.byKey = new Map();
      for (const model of next) {
        for (const line of model.lines) state.byKey.set(line.key, line);
      }
      const z = map.getZoom();
      state.bakedZoom = z;
      for (const model of next) bundleModel(model, z);
      if (styleReady) {
        syncBundleLayers();
        pushStops();
        pushReach();
        applyEmphasis();
        applySelection();
        syncLabelDom();
      }
    },

    /** 兼容旧调用：清空所有区域 */
    clearModels() {
      this.setModels([]);
    },

    /** 标注避让的可视区边距：面板 / 抽屉遮挡的区域里不放标签 */
    setLabelInsets(insets) {
      state.labelInsets = {
        left: Math.max(0, insets?.left ?? 0),
        top: Math.max(0, insets?.top ?? 0),
        right: Math.max(0, insets?.right ?? 0),
        bottom: Math.max(0, insets?.bottom ?? 0),
      };
      if (styleReady) scheduleLabelLayout();
    },

    /** 设置候选线路（下一层可选项）：只是加粗一点，其它线路照常显示 */
    setCandidates(keys) {
      state.candidates = new Set(keys || []);
      if (styleReady) {
        applyEmphasis();
        syncLabelDom();
      }
    },

    /** 设置多级选择：lineKeys / stopKeys 可以是多个（叠加显示） */
    setSelection(sel) {
      state.selection = {
        lineKeys: new Set(sel?.lineKeys || []),
        stopKeys: new Set(sel?.stopKeys || []),
      };
      if (styleReady) {
        applySelection();
        syncLabelDom();
      }
    },

    /** 只改半径圆的大小（拖动滑块时实时预览，不清空已加载的线路） */
    setRadius(radius) {
      if (!state.scene) return;
      state.scene = { ...state.scene, radius };
      if (styleReady) pushScene();
    },

    setPickMode(on) {
      state.pickMode = !!on;
      clearHover();
      map.getCanvas().style.cursor = on ? 'crosshair' : '';
      labelLayer.classList.toggle('is-picking', state.pickMode);
    },

    setLineLabels(visible) {
      const next = !!visible;
      if (state.lineLabels === next) return;
      state.lineLabels = next;
      syncLabelDom();
    },
    isLineLabels: () => state.lineLabels,

    setReach(items) {
      state.reach = (items || []).filter(
        (it): it is { key: string; steps: number } =>
          !!it && typeof it.key === 'string' && Number.isFinite(it.steps),
      );
      if (styleReady) pushReach();
    },

    exportImage,

    fit,
    fitPoints,
  };

  return api;
}
