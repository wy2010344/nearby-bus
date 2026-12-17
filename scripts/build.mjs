/**
 * 把 src/main.ts 及其依赖打包成浏览器可直接加载的 ESM：dist/app.js（带 sourcemap）。
 * vendor/ 下的 MapLibre 是第三方预构建产物，保持外部引用不打包。
 *
 *   node scripts/build.mjs          构建一次
 *   node scripts/build.mjs --watch  监听源码改动自动重建
 */
import { build, context } from 'esbuild';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const watch = process.argv.includes('--watch');

/** 读取 .env.local（KEY=VALUE 逐行），用于注入高德 Web 服务 key，避免写进源码 */
function loadEnvLocal(file) {
  if (!existsSync(file)) return {};
  const env = {};
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    env[line.slice(0, eq).trim()] = value;
  }
  return env;
}

const envLocal = loadEnvLocal(resolve(root, '.env.local'));
const amapKey = process.env.AMAP_KEY || envLocal.AMAP_KEY || '';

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
  define: {
    __AMAP_KEY__: JSON.stringify(amapKey),
  },
};

if (watch) {
  const ctx = await context(options);
  await ctx.watch();
  console.log('[build] 正在监听 src/ 改动…');
} else {
  await build(options);
}
