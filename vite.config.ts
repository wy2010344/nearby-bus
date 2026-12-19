import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

/**
 * 纯静态单页应用：Vite 负责打包，vite-plugin-pwa（Workbox）负责生成 Service Worker
 * 与 precache manifest，不再手写 sw.js / 缓存版本清单。
 *
 * base 用相对路径，页面、资源与 SW 在 GitHub Pages 子路径（/nearby-bus/）下也能工作。
 * registerType=autoUpdate：新版本 SW 激活后自动清理旧缓存；页面内的注册仍由 src/pwa.ts
 * 接管（本地开发禁用、安装到桌面按钮），所以这里 injectRegister 设为 null。
 */
export default defineConfig({
  base: './',
  plugins: [
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: false,
      // 清单图标已由 workbox.globPatterns 的 png 覆盖，manifest.webmanifest 由插件自动加入预缓存，避免重复条目
      includeManifestIcons: false,
      manifest: {
        id: './',
        name: '附近公交线网',
        short_name: '附近公交',
        description:
          '定位或在地图上选点，一次看清半径内所有公交站、经过的线路与走向，每条线路不重复配色并排叠在真实地图上。',
        lang: 'zh-CN',
        dir: 'ltr',
        start_url: './',
        scope: './',
        display: 'standalone',
        display_override: ['standalone', 'minimal-ui'],
        orientation: 'any',
        background_color: '#0c0f14',
        theme_color: '#0c0f14',
        categories: ['travel', 'navigation', 'utilities'],
        icons: [
          { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: 'icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // 注册由 src/pwa.ts 自己完成（injectRegister: false），这里显式声明：
        // 首次安装完成即接管当前页面（不必等下一次刷新），新版本就绪后立即激活
        skipWaiting: true,
        clientsClaim: true,
        globPatterns: ['**/*.{js,css,html,png,svg}'],
        maximumFileSizeToCacheInBytes: 2 * 1024 * 1024,
        navigateFallback: 'index.html',
        runtimeCaching: [
          {
            urlPattern: ({ sameOrigin }) => sameOrigin,
            handler: 'StaleWhileRevalidate',
            options: {
              cacheName: 'nearby-bus-assets',
              expiration: { maxEntries: 64 },
            },
          },
          {
            urlPattern: ({ url }) =>
              /tiles\.openfreemap\.org|basemaps\.cartocdn\.com|tile\.openstreetmap\.org/.test(url.hostname),
            handler: 'CacheFirst',
            options: {
              cacheName: 'nearby-bus-tiles',
              expiration: { maxEntries: 260, maxAgeSeconds: 30 * 24 * 60 * 60 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
        ],
      },
    }),
  ],
  build: {
    target: 'es2022',
    // MapLibre 单独成块约 1.1 MB，属于预期体积，避免每次构建都刷大块警告
    chunkSizeWarningLimit: 1200,
    // 线上不发布 sourcemap（产物更小、不暴露源码映射）；本地调试用 dev server 自带映射
    sourcemap: false,
    rolldownOptions: {
      output: {
        // MapLibre 单独成块：业务代码小改只换入口块，大体积的底图库长期命中浏览器缓存
        codeSplitting: {
          groups: [{ name: 'maplibre', test: /[\\/]vendor[\\/]maplibre-gl\.mjs$/ }],
        },
      },
    },
  },
});
