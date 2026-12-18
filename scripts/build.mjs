/**
 * 把 src/main.ts 及其依赖打包成浏览器可直接加载的 ESM：dist/app.js（带 sourcemap）。
 * vendor/ 下的 MapLibre 是第三方预构建产物，保持外部引用不打包。
 * 高德 key 不参与构建（避免泄露），由用户在界面「数据源设置」里填写并保存在本机 localStorage。
 *
 *   node scripts/build.mjs          构建一次
 *   node scripts/build.mjs --watch  监听源码改动自动重建
 */
import { build, context } from 'esbuild';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const watch = process.argv.includes('--watch');

/** @type {import('esbuild').BuildOptions} */
const options = {
  entryPoints: [resolve(root, 'src/main.ts')],
  outfile: resolve(root, 'dist/app.js'),
  bundle: true,
  format: 'esm',
  target: ['es2022'],
  sourcemap: true,
  external: ['../vendor/maplibre-gl.mjs'],
  legalComments: 'none',
  logLevel: 'info',
};

if (watch) {
  const ctx = await context(options);
  await ctx.watch();
  console.log('[build] 正在监听 src/ 改动…');
} else {
  await build(options);
}
