/**
 * Service Worker：离线应用外壳 + 地图瓦片运行时缓存
 *
 * - 应用外壳（html/css/js/示例数据/图标）：安装时预缓存；页面导航走“网络优先、离线回退缓存”，
 *   其他同源静态资源缓存优先并在后台静默更新（stale-while-revalidate），所以联网时总能拿到新版本。
 * - 底图瓦片 / 样式 / 字体（跨域 GET）：缓存优先 + 限量（FIFO）保存，看过的地方离线也能出底图。
 * - Overpass 查询是 POST 且页面自己用 IndexedDB 管理城市/按点缓存，Service Worker 不介入。
 * - 本地开发（localhost / 127.0.0.1）：不启用缓存，并自毁清理旧版本，避免开发时读到旧文件。
 *
 * 改动预缓存清单或缓存策略时，把 VERSION 加一，旧缓存会在激活时自动清掉。
 */
const VERSION = 'v15';
const APP_CACHE = `nearby-bus-app-${VERSION}`;
const RUNTIME_CACHE = `nearby-bus-runtime-${VERSION}`;
const RUNTIME_MAX = 260; // 运行时缓存条目上限（约 15–30 MB 瓦片）

const IS_LOCAL_DEV = /^(localhost|127\.0\.0\.1|\[::1\]|::1)$/.test(self.location.hostname);

if (IS_LOCAL_DEV) {
  // 本地开发：接管后清空所有 nearby-bus 缓存、注销自身，并让已打开的页面重新加载拿新文件
  self.addEventListener('install', () => self.skipWaiting());
  self.addEventListener('activate', (event) => {
    event.waitUntil(
      (async () => {
        const keys = await caches.keys().catch(() => []);
        await Promise.all(
          keys.filter((k) => k.startsWith('nearby-bus-')).map((k) => caches.delete(k).catch(() => false)),
        );
        await self.registration.unregister().catch(() => false);
        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true }).catch(() => []);
        for (const client of clients) {
          try {
            client.navigate?.(client.url);
          } catch {
            /* ignore */
          }
        }
      })(),
    );
  });
} else {
  const PRECACHE = [
    './',
    './index.html',
    './styles.css',
    './manifest.webmanifest',
    './vendor/maplibre-gl.mjs',
    './vendor/maplibre-gl-worker.mjs',
    './vendor/maplibre-gl-shared.mjs',
    './vendor/maplibre-gl.css',
    './data/demo-data.js',
    './src/main.js',
    './src/mapview.js',
    './src/transit.js',
    './src/colors.js',
    './src/offsets.js',
    './src/bundling.js',
    './src/radius.js',
    './src/theme.js',
    './src/overpass.js',
    './src/cities.js',
    './src/cache.js',
    './src/pwa.js',
    './src/selection.js',
    './icons/icon-192.png',
    './icons/icon-512.png',
  ];

  self.addEventListener('install', (event) => {
    event.waitUntil(
      (async () => {
        const cache = await caches.open(APP_CACHE);
        await cache.addAll(PRECACHE.map((url) => new Request(url, { cache: 'reload' })));
        await self.skipWaiting();
      })(),
    );
  });

  self.addEventListener('activate', (event) => {
    event.waitUntil(
      (async () => {
        const keep = new Set([APP_CACHE, RUNTIME_CACHE]);
        const keys = await caches.keys();
        await Promise.all(keys.filter((k) => !keep.has(k) && k.startsWith('nearby-bus-')).map((k) => caches.delete(k)));
        await self.clients.claim();
      })(),
    );
  });

  self.addEventListener('message', (event) => {
    if (event.data === 'SKIP_WAITING') self.skipWaiting();
  });

  self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;
    let url;
    try {
      url = new URL(req.url);
    } catch {
      return;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
    if (url.origin === self.location.origin) {
      event.respondWith(handleSameOrigin(event, req, url));
    } else if (!/\/api\/interpreter/.test(url.pathname)) {
      event.respondWith(handleRuntime(event, req));
    }
  });

  const scopeUrl = (rel) => new URL(rel, self.registration.scope).href;

  async function handleSameOrigin(event, req, url) {
    const cache = await caches.open(APP_CACHE);
    const indexUrl = scopeUrl('./index.html');

    // 页面导航：联网优先，离线/超时回退缓存的 index.html
    if (req.mode === 'navigate') {
      try {
        const res = await fetch(req);
        if (res && res.ok) event.waitUntil(cache.put(indexUrl, res.clone()).catch(() => {}));
        return res;
      } catch {
        const shell = await cache.match(indexUrl);
        return shell || Response.error();
      }
    }

    // 同源静态资源：先给缓存，后台顺手更新
    const hit = await cache.match(req, { ignoreSearch: true });
    const refresh = fetch(req)
      .then((res) => {
        if (res && res.ok) return cache.put(req, res.clone()).then(() => res).catch(() => res);
        return res;
      })
      .catch(() => null);
    if (hit) {
      event.waitUntil(refresh.catch(() => {}));
      return hit;
    }
    const res = await refresh;
    return res || Response.error();
  }

  async function handleRuntime(event, req) {
    const cache = await caches.open(RUNTIME_CACHE);
    const hit = await cache.match(req);
    if (hit) {
      event.waitUntil(
        fetch(req)
          .then((res) => {
            if (res && res.ok && res.type !== 'opaque') return cache.put(req, res.clone());
            return null;
          })
          .catch(() => {}),
      );
      return hit;
    }
    try {
      const res = await fetch(req);
      if (res && res.ok && res.type !== 'opaque') {
        await cache.put(req, res.clone());
        await trimRuntime(cache);
      }
      return res;
    } catch {
      return Response.error();
    }
  }

  async function trimRuntime(cache) {
    try {
      const keys = await cache.keys();
      if (keys.length <= RUNTIME_MAX) return;
      for (let i = 0; i < keys.length - RUNTIME_MAX; i++) await cache.delete(keys[i]);
    } catch {
      /* ignore */
    }
  }
}
