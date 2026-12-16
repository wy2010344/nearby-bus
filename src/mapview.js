/**
 * MapLibre 地图视图：底图 + 半径圆 + 线路 + 站点 + 选中高亮。
 * 只负责“画”和把地图上的点击/悬停回调出去，不关心数据从哪来。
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

const WIDTH_ALL = ['interpolate', ['linear'], ['zoom'], 11, 1.5, 14, 2.3, 17, 3.6];
const WIDTH_DIM = ['interpolate', ['linear'], ['zoom'], 11, 1.0, 14, 1.4, 17, 2.0];
const CASING_ALL = ['interpolate', ['linear'], ['zoom'], 11, 3.6, 14, 5.2, 17, 7.8];
const CASING_DIM = ['interpolate', ['linear'], ['zoom'], 11, 1.8, 14, 2.4, 17, 3.2];
const WIDTH_SEL = ['interpolate', ['linear'], ['zoom'], 11, 2.8, 14, 4.6, 17, 7.0];
const CASING_SEL = ['interpolate', ['linear'], ['zoom'], 11, 5.2, 14, 7.4, 17, 10.6];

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
  return { left: Math.round(left), right: Math.round(right), top: Math.round(top), bottom: Math.round(bottom) };
}

/**
 * @param {HTMLElement} container
 * @param {{
 *   onLineClick?: (lineKey: string) => void,
 *   onStopClick?: (stopKey: string) => void,
 *   onBlankClick?: () => void,
 *   onPick?: (p: {lat: number, lon: number}) => void,
 * }} handlers
 */
export function createMapView(container, handlers = {}) {
  const state = {
    scene: null,
    model: null,
    selection: { lineKey: null, stopKey: null },
    pickMode: false,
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
    pushScene();
    pushModel();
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

  /* ---------------- 图层 ---------------- */

  function ensureOverlay() {
    if (typeof map.getSource !== 'function') return;
    const addSource = (id, def) => {
      if (!map.getSource(id)) map.addSource(id, def);
    };
    addSource('area', { type: 'geojson', data: emptyFC() });
    addSource('routes', { type: 'geojson', data: emptyFC() });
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
    addLayer({
      id: 'routes-casing',
      type: 'line',
      source: 'routes',
      layout: LINE_LAYOUT,
      paint: { 'line-color': '#ffffff', 'line-opacity': 0.88, 'line-width': CASING_ALL },
    });
    addLayer({
      id: 'routes-line',
      type: 'line',
      source: 'routes',
      layout: LINE_LAYOUT,
      paint: {
        'line-color': ['get', 'color'],
        'line-opacity': 0.94,
        'line-width': WIDTH_ALL,
      },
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
      id: 'sel-casing',
      type: 'line',
      source: 'route-sel',
      layout: LINE_LAYOUT,
      paint: { 'line-color': '#ffffff', 'line-opacity': 0.96, 'line-width': CASING_SEL },
    });
    addLayer({
      id: 'sel-line',
      type: 'line',
      source: 'route-sel',
      layout: LINE_LAYOUT,
      paint: { 'line-color': ['get', 'color'], 'line-opacity': 1, 'line-width': WIDTH_SEL },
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

  /* ---------------- 数据 → GeoJSON ---------------- */

  function lineFeatures(line) {
    const out = [];
    for (const seg of line.segments) {
      out.push({
        type: 'Feature',
        properties: { lineKey: line.key, color: line.color },
        geometry: { type: 'LineString', coordinates: seg },
      });
    }
    return out;
  }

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

  function resetLinePaints() {
    if (!map.getLayer('routes-line')) return;
    map.setPaintProperty('routes-line', 'line-opacity', 0.94);
    map.setPaintProperty('routes-line', 'line-width', WIDTH_ALL);
    map.setPaintProperty('routes-casing', 'line-opacity', 0.88);
    map.setPaintProperty('routes-casing', 'line-width', CASING_ALL);
    map.setPaintProperty('stops-circle', 'circle-opacity', 1);
  }

  function pushModel() {
    const routesSrc = map.getSource?.('routes');
    if (!routesSrc) return;
    const model = state.model;
    const features = [];
    if (model) for (const line of model.lines) features.push(...lineFeatures(line));
    routesSrc.setData({ type: 'FeatureCollection', features });
    map.getSource('stops').setData({
      type: 'FeatureCollection',
      features: model ? model.stops.map(stopFeature) : [],
    });
    map.getSource('route-sel').setData(emptyFC());
    map.getSource('line-stops').setData(emptyFC());
    map.getSource('stop-ring').setData(emptyFC());
    resetLinePaints();
  }

  function applySelection() {
    if (!map.getSource?.('route-sel')) return;
    const { model } = state;
    const { lineKey, stopKey } = state.selection;
    if (!model) {
      pushModel();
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

    let strongKeys = null;
    let exclusive = false;
    if (selLine) {
      strongKeys = [selLine.key];
      exclusive = true;
    } else if (selStop) {
      strongKeys = selStop.lines;
    }
    if (!strongKeys || strongKeys.length === 0) {
      resetLinePaints();
      return;
    }

    const inStrong = ['in', ['get', 'lineKey'], ['literal', strongKeys]];
    const lineOpacity = exclusive
      ? ['case', ['==', ['get', 'lineKey'], selLine.key], 0, inStrong, 0.95, 0.07]
      : ['case', inStrong, 0.95, 0.07];
    const casingOpacity = exclusive
      ? ['case', ['==', ['get', 'lineKey'], selLine.key], 0, inStrong, 0.9, 0]
      : ['case', inStrong, 0.9, 0];

    map.setPaintProperty('routes-line', 'line-opacity', lineOpacity);
    map.setPaintProperty('routes-line', 'line-width', ['case', inStrong, WIDTH_ALL, WIDTH_DIM]);
    map.setPaintProperty('routes-casing', 'line-opacity', casingOpacity);
    map.setPaintProperty('routes-casing', 'line-width', ['case', inStrong, CASING_ALL, CASING_DIM]);

    const keepStopKeys = selLine
      ? lineStops.map((s) => s.key)
      : selStop
        ? [selStop.key]
        : [];
    map.setPaintProperty(
      'stops-circle',
      'circle-opacity',
      keepStopKeys.length
        ? ['case', ['in', ['get', 'stopKey'], ['literal', keepStopKeys]], 1, 0.32]
        : 1,
    );
  }

  /* ---------------- 视角 ---------------- */

  function uiPadding() {
    const wide = window.innerWidth > 860;
    const rect = document.getElementById('panel')?.getBoundingClientRect();
    if (wide && rect && rect.width > 0) {
      return clampPadding({
        left: rect.right + 28,
        right: 56,
        top: 44,
        bottom: 44,
      });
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

  /* ---------------- 事件 ---------------- */

  const onLine = (e) => {
    if (state.pickMode) return;
    const f = e.features?.[0];
    if (f) handlers.onLineClick?.(f.properties.lineKey);
  };
  const onStop = (e) => {
    if (state.pickMode) return;
    const f = e.features?.[0];
    if (f) handlers.onStopClick?.(f.properties.stopKey);
  };

  map.on('click', 'routes-line', onLine);
  map.on('click', 'routes-casing', onLine);
  map.on('click', 'sel-line', onLine);
  map.on('click', 'sel-casing', onLine);
  map.on('click', 'stops-circle', onStop);
  map.on('click', 'line-stops', onStop);
  map.on('click', 'stop-ring', onStop);

  map.on('click', (e) => {
    if (state.pickMode) {
      handlers.onPick?.({ lat: e.lngLat.lat, lon: e.lngLat.lng });
      return;
    }
    const layers = [
      'routes-line',
      'routes-casing',
      'sel-line',
      'sel-casing',
      'stops-circle',
      'line-stops',
      'stop-ring',
    ].filter((id) => map.getLayer(id));
    const hit = layers.length ? map.queryRenderedFeatures(e.point, { layers }) : [];
    if (!hit.length) handlers.onBlankClick?.();
  });

  const api = {
    getMap: () => map,
    isPicking: () => state.pickMode,

    /** 切换查询中心/半径：更新圆与中心点，清掉旧线路并飞到新范围 */
    setScene(scene, { animate = true } = {}) {
      state.scene = { ...scene };
      state.model = null;
      state.selection = { lineKey: null, stopKey: null };
      if (styleReady) {
        pushScene();
        pushModel();
      }
      fit(scene, animate);
    },

    /** 填充线路与站点（model 为 null 表示清空） */
    setModel(model, { fit: shouldFit = false, animate = true } = {}) {
      state.model = model;
      state.selection = { lineKey: null, stopKey: null };
      if (styleReady) {
        pushModel();
        applySelection();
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
      map.getCanvas().style.cursor = on ? 'crosshair' : '';
    },

    fit,
  };

  return api;
}
