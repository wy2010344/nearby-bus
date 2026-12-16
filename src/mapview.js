/**
 * MapLibre 地图视图：底图 + 半径圆 + 线路（每条线独立图层、可微偏移）+ 站点 + 选中高亮。
 *
 * 为什么每条线路一个图层：同一路段常有多条公交线完全重叠，如果画在同一个图层里，
 * 只能看到最上层那一条的颜色。这里给每条线一个 GeoJSON 源 + 两个图层（白描边 + 彩色线），
 * 用 line-translate 让共路段的线路在屏幕上错开几像素，彩色带状并排显示。
 * 同时，命中检测不再依赖图层委托，而是自己做（按像素距离找最近的那条“错开后的线”）。
 */
import * as maplibregl from '../vendor/maplibre-gl.mjs';

const STYLE_URL = 'https://tiles.openfreemap.org/styles/positron';
const ACCENT = '#ff6a2b';

// 底图兜底：OpenFreeMap 拉不到时依次退到 CARTO 浅色栅格、OSM 标准栅格
const RASTER_FALLBACKS = [
  {
    name: 'carto-light',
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
    name: 'osm',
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

// 并排的线路：细一点，留出白色描边
const W_BUNDLE = ['interpolate', ['linear'], ['zoom'], 11, 1.2, 14, 1.8, 17, 2.8];
const C_BUNDLE = ['interpolate', ['linear'], ['zoom'], 11, 2.6, 14, 3.4, 17, 4.8];
// 选中的线路：回到真实位置并加粗
const W_SEL = ['interpolate', ['linear'], ['zoom'], 11, 2.8, 14, 4.4, 17, 6.6];
const C_SEL = ['interpolate', ['linear'], ['zoom'], 11, 5.2, 14, 7.2, 17, 10.2];

const emptyFC = () => ({ type: 'FeatureCollection', features: [] });

function circleRing(lat, lon, radiusM, steps = 72) {
  const R = 6371008.8;
  const d = radiusM / R;
  const latR = (lat * Math.PI) / 180;
  const lonR = (lon * Math.PI) / 180;
  const ring = [];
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

function clampPadding(pad) {
  const w = window.innerWidth;
  const h = window.innerHeight;
  let { left, right, top, bottom } = pad;
  const maxH = w * 0.62;
  if (left + right > maxH) {
    const k = maxH / (left + right);
    left *= k;
    right *= k;
  }
  const maxV = h * 0.62;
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

/**
 * @param {HTMLElement} container
 * @param {{
 *   onLineClick?: (lineKey: string) => void,
 *   onStopClick?: (stopKey: string) => void,
 *   onBlankClick?: () => void,
 *   onPick?: (p: {lat: number, lon: number}) => void,
 *   onHover?: (hit: null | {type: 'line'|'stop', key: string, point: {x: number, y: number}}) => void,
 * }} handlers
 */
export function createMapView(container, handlers = {}) {
  const state = {
    scene: null,
    model: null,
    byKey: new Map(),
    selection: { lineKey: null, stopKey: null },
    pickMode: false,
    entries: [], // 每条线路的图层：{ key, srcId, casId, lnId, offset }
  };
  let styleReady = false;
  let fallbackIndex = 0;
  let fallbackTimer = 0;

  const map = new maplibregl.Map({
    container,
    style: STYLE_URL,
    center: [102.713, 25.0365],
    zoom: 14.4,
    minZoom: 3,
    maxZoom: 19,
    attributionControl: { compact: true },
    dragRotate: false,
    pitchWithRotate: false,
    touchPitch: false,
  });
  map.touchZoomRotate?.disableRotation?.();
  map.keyboard?.disableRotation?.();
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
  map.addControl(new maplibregl.ScaleControl({ unit: 'metric', maxWidth: 110 }), 'bottom-right');

  /* ---------------- 底图兜底 ---------------- */

  function tryFallback() {
    if (fallbackIndex >= RASTER_FALLBACKS.length) return;
    const fb = RASTER_FALLBACKS[fallbackIndex++];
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
    ensureOverlay();
    syncBundleLayers();
    pushScene();
    pushStops();
    applySelection();
  });

  map.on('error', (e) => {
    if (styleReady) return;
    const msg = String(e?.error?.message || '');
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

  function ensureOverlay() {
    if (typeof map.getSource !== 'function') return;
    const addSource = (id, def) => {
      if (!map.getSource(id)) map.addSource(id, def);
    };
    addSource('area', { type: 'geojson', data: emptyFC() });
    addSource('route-sel', { type: 'geojson', data: emptyFC() });
    addSource('stops', { type: 'geojson', data: emptyFC() });
    addSource('line-stops', { type: 'geojson', data: emptyFC() });
    addSource('stop-ring', { type: 'geojson', data: emptyFC() });
    addSource('center', { type: 'geojson', data: emptyFC() });

    const addLayer = (def) => {
      if (!map.getLayer(def.id)) map.addLayer(def);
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
      paint: { 'line-color': '#ffffff', 'line-opacity': 0.96, 'line-width': C_SEL },
    });
    addLayer({
      id: 'sel-line',
      type: 'line',
      source: 'route-sel',
      layout: LINE_LAYOUT,
      paint: { 'line-color': ['get', 'color'], 'line-opacity': 1, 'line-width': W_SEL },
    });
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
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, 4, 14, 5.4, 17, 7.4],
        'circle-color': '#ffffff',
        'circle-stroke-color': '#0f172a',
        'circle-stroke-width': 2,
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
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 2,
      },
    });
  }

  /* ---------------- 每条线路一个源 + 图层 ---------------- */

  function lineFeatures(line) {
    return line.segments.map((seg) => ({
      type: 'Feature',
      properties: { lineKey: line.key, color: line.color },
      geometry: { type: 'LineString', coordinates: seg },
    }));
  }

  function removeBundleLayers() {
    for (const e of state.entries) {
      if (map.getLayer(e.lnId)) map.removeLayer(e.lnId);
      if (map.getLayer(e.casId)) map.removeLayer(e.casId);
      if (map.getSource(e.srcId)) map.removeSource(e.srcId);
    }
    state.entries = [];
  }

  function syncBundleLayers() {
    removeBundleLayers();
    const model = state.model;
    if (!model || !map.getLayer?.('sel-casing')) return;
    model.lines.forEach((line, i) => {
      if (!line.segments.length) return;
      const srcId = `nb-ln-src-${i}`;
      const casId = `nb-ln-cas-${i}`;
      const lnId = `nb-ln-${i}`;
      const off = Array.isArray(line.offset) ? line.offset : [0, 0];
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
            'line-color': '#ffffff',
            'line-opacity': 0.86,
            'line-width': C_BUNDLE,
            'line-translate': off,
            'line-translate-anchor': 'viewport',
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
            'line-translate': off,
            'line-translate-anchor': 'viewport',
          },
        },
        'sel-casing',
      );
      state.entries.push({ key: line.key, srcId, casId, lnId, offset: off });
    });
  }

  /* ---------------- 数据 → GeoJSON ---------------- */

  function stopFeature(stop) {
    return {
      type: 'Feature',
      properties: { stopKey: stop.key },
      geometry: { type: 'Point', coordinates: [stop.lon, stop.lat] },
    };
  }

  function pushScene() {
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

  function pushStops() {
    const src = map.getSource?.('stops');
    if (!src) return;
    src.setData({
      type: 'FeatureCollection',
      features: state.model ? state.model.stops.map(stopFeature) : [],
    });
  }

  function clearSelectionSources() {
    map.getSource?.('route-sel')?.setData(emptyFC());
    map.getSource?.('line-stops')?.setData(emptyFC());
    map.getSource?.('stop-ring')?.setData(emptyFC());
  }

  function applyEmphasis() {
    if (!map.getLayer?.('sel-casing')) return;
    const { model, selection } = state;
    const selLine = model && selection.lineKey ? model.lines.find((l) => l.key === selection.lineKey) : null;
    const selStop = model && selection.stopKey ? model.stops.find((s) => s.key === selection.stopKey) : null;

    let strong = null;
    if (selLine) strong = new Set([selLine.key]);
    else if (selStop) strong = new Set(selStop.lines);
    if (strong && strong.size === 0) strong = null;

    for (const e of state.entries) {
      let lineOp = 0.95;
      let casOp = 0.86;
      if (strong) {
        const on = strong.has(e.key);
        if (selLine) {
          // 选中的线路由 sel-line 图层画在真实位置，基础图层里让位
          lineOp = on ? 0 : 0.07;
          casOp = on ? 0 : 0;
        } else {
          lineOp = on ? 0.96 : 0.07;
          casOp = on ? 0.86 : 0;
        }
      }
      map.setPaintProperty(e.lnId, 'line-opacity', lineOp);
      map.setPaintProperty(e.casId, 'line-opacity', casOp);
    }

    let keep = null;
    if (selLine) keep = selLine.stopKeys;
    else if (selStop) keep = [selStop.key];
    const expr =
      keep && keep.length
        ? ['case', ['in', ['get', 'stopKey'], ['literal', keep]], 1, 0.32]
        : 1;
    if (map.getLayer('stops-circle')) map.setPaintProperty('stops-circle', 'circle-opacity', expr);
  }

  function applySelection() {
    if (!map.getSource?.('route-sel')) return;
    const { model } = state;
    const { lineKey, stopKey } = state.selection;
    if (!model) {
      pushStops();
      clearSelectionSources();
      applyEmphasis();
      return;
    }
    const selLine = lineKey ? model.lines.find((l) => l.key === lineKey) : null;
    const selStop = stopKey ? model.stops.find((s) => s.key === stopKey) : null;

    map.getSource('route-sel').setData({
      type: 'FeatureCollection',
      features: selLine ? lineFeatures(selLine) : [],
    });
    map.getSource('stop-ring').setData({
      type: 'FeatureCollection',
      features: selStop ? [stopFeature(selStop)] : [],
    });
    const lineStopKeys = selLine ? new Set(selLine.stopKeys) : null;
    const lineStops = lineStopKeys ? model.stops.filter((s) => lineStopKeys.has(s.key)) : [];
    map.getSource('line-stops').setData({
      type: 'FeatureCollection',
      features: lineStops.map(stopFeature),
    });
    applyEmphasis();
  }

  /* ---------------- 命中检测（考虑微偏移，按屏幕像素距离找最近） ---------------- */

  function nearestStopHit(point) {
    const layers = ['line-stops', 'stop-ring', 'stops-circle'].filter((id) => map.getLayer(id));
    if (!layers.length) return null;
    const pad = 6;
    const feats = map.queryRenderedFeatures(
      [
        [point.x - pad, point.y - pad],
        [point.x + pad, point.y + pad],
      ],
      { layers },
    );
    for (const f of feats) {
      const k = f.properties?.stopKey;
      if (k) return k;
    }
    return null;
  }

  const bboxCache = new WeakMap();
  function lineBoxes(line) {
    let boxes = bboxCache.get(line);
    if (!boxes) {
      boxes = line.segments.map((seg) => {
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
      bboxCache.set(line, boxes);
    }
    return boxes;
  }

  function distToEntry(point, entry) {
    const line = state.byKey.get(entry.key);
    if (!line) return Infinity;
    const off = entry.key === state.selection.lineKey ? [0, 0] : entry.offset;
    const ox = off[0] || 0;
    const oy = off[1] || 0;
    const px = point.x;
    const py = point.y;
    // 粗筛：把光标按偏移反推回经纬度，只对附近容差内的路段做逐点投影
    const ll = map.unproject([px - ox, py - oy]);
    const tolDeg = ((24 / (512 * 2 ** map.getZoom())) * 360) * 2;
    const boxes = lineBoxes(line);
    let best = Infinity;
    for (let s = 0; s < line.segments.length; s++) {
      const b = boxes[s];
      if (
        ll.lng < b[0] - tolDeg ||
        ll.lng > b[2] + tolDeg ||
        ll.lat < b[1] - tolDeg ||
        ll.lat > b[3] + tolDeg
      ) {
        continue;
      }
      const seg = line.segments[s];
      let prevX = 0;
      let prevY = 0;
      let hasPrev = false;
      for (let i = 0; i < seg.length; i++) {
        const p = map.project(seg[i]);
        const x = p.x + ox;
        const y = p.y + oy;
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

  function nearestLineHit(point) {
    if (!state.entries.length) return null;
    const layers = ['sel-line', ...state.entries.map((e) => e.lnId)].filter((id) =>
      map.getLayer(id),
    );
    if (!layers.length) return null;
    const r = 9;
    const feats = map.queryRenderedFeatures(
      [
        [point.x - r, point.y - r],
        [point.x + r, point.y + r],
      ],
      { layers },
    );
    if (!feats.length) return null;
    const keys = new Set();
    for (const f of feats) {
      const k = f.properties?.lineKey;
      if (k) keys.add(k);
    }
    let bestKey = null;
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

  function hitAt(point) {
    const stopKey = nearestStopHit(point);
    if (stopKey) return { type: 'stop', key: stopKey };
    const lineKey = nearestLineHit(point);
    if (lineKey) return { type: 'line', key: lineKey };
    return null;
  }

  /* ---------------- 事件 ---------------- */

  let lastHoverId = '';
  let hovering = false;

  function emitHover(point) {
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

  function clearHover() {
    if (!hovering) return;
    hovering = false;
    lastHoverId = '';
    if (!state.pickMode) map.getCanvas().style.cursor = '';
    handlers.onHover?.(null);
  }

  map.on('mousemove', (e) => {
    if (state.pickMode) return;
    if (e.originalEvent?.buttons) {
      clearHover();
      return;
    }
    emitHover(e.point);
  });
  map.on('mouseout', () => clearHover());
  map.getCanvas().addEventListener('mouseleave', clearHover);

  map.on('click', (e) => {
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

  function uiPadding() {
    const wide = window.innerWidth > 860;
    const rect = document.getElementById('panel')?.getBoundingClientRect();
    if (wide && rect && rect.width > 0) {
      return clampPadding({ left: rect.right + 28, right: 56, top: 44, bottom: 44 });
    }
    const bottom = rect && rect.height > 0 ? window.innerHeight - rect.top + 20 : 220;
    return clampPadding({ left: 28, right: 28, top: 40, bottom });
  }

  function fit(scene, animate = true) {
    if (!scene) return;
    const { lat, lon, radius } = scene;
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

  /* ---------------- 对外 API ---------------- */

  const api = {
    getMap: () => map,
    isPicking: () => state.pickMode,

    /** 切换查询中心/半径：更新圆与中心点，清掉旧线路并飞到新范围 */
    setScene(scene, { animate = true } = {}) {
      state.scene = { ...scene };
      state.model = null;
      state.byKey = new Map();
      state.selection = { lineKey: null, stopKey: null };
      if (styleReady) {
        pushScene();
        syncBundleLayers();
        pushStops();
        clearSelectionSources();
        applyEmphasis();
      }
      fit(scene, animate);
    },

    /** 填充线路与站点（model 为 null 表示清空） */
    setModel(model, { fit: shouldFit = false, animate = true } = {}) {
      state.model = model;
      state.byKey = new Map(model ? model.lines.map((l) => [l.key, l]) : []);
      state.selection = { lineKey: null, stopKey: null };
      if (styleReady) {
        syncBundleLayers();
        pushStops();
        clearSelectionSources();
        applyEmphasis();
      }
      if (model && shouldFit) {
        fit({ lat: model.center.lat, lon: model.center.lon, radius: model.radius }, animate);
      }
    },

    setSelection(sel) {
      state.selection = { lineKey: sel?.lineKey ?? null, stopKey: sel?.stopKey ?? null };
      if (styleReady) applySelection();
    },

    setPickMode(on) {
      state.pickMode = !!on;
      clearHover();
      map.getCanvas().style.cursor = on ? 'crosshair' : '';
    },

    fit,
  };

  return api;
}
