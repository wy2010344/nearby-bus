/**
 * 抓取一份真实 Overpass 快照，生成离线示例数据（供页面默认展示，不依赖实时网络）。
 *
 * 用法：
 *   node scripts/fetch-snapshot.mjs <lat> <lon> <radius> <label>
 * 例：
 *   node scripts/fetch-snapshot.mjs 25.0365 102.7130 500 "昆明 · 南屏街"
 *
 * 输出：
 *   scripts/fixtures/demo-raw.json  原始 Overpass 响应（测试用，不进站点产物）
 *   public/data/demo-data.js        window.__NEARBY_BUS_DEMO__ = { meta, raw }（raw 做紧凑编码，约省 6 成体积）
 */
import { writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { queryOverpass } from '../src/overpass.ts';
import { buildModel, buildConflictGraph, compactRaw } from '../src/transit.ts';
import { assignColors } from '../src/colors.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [, , latArg, lonArg, radiusArg, ...labelParts] = process.argv;
const lat = Number(latArg ?? 25.0365);
const lon = Number(lonArg ?? 102.713);
const radius = Number(radiusArg ?? 500);
const label = labelParts.join(' ') || '昆明 · 南屏街';

if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(radius)) {
  console.error('用法: node scripts/fetch-snapshot.mjs <lat> <lon> <radius> [label]');
  process.exit(1);
}

console.log(`[snapshot] 查询 (${lat}, ${lon}) r=${radius}m …`);
const started = Date.now();
const res = await queryOverpass({
  lat,
  lon,
  radius,
  onProgress: ({ mirror, attempt }) => console.log(`  → 尝试 ${mirror}（第 ${attempt} 次）`),
});
console.log(`[snapshot] 成功: ${res.mirror}，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`);

const raw = res.data;
const model = buildModel(raw, { lat, lon, radius });
const colors = assignColors(
  model.lines.map((l) => l.key),
  buildConflictGraph(model.lines),
);

const rawPath = resolve(root, 'scripts/fixtures/demo-raw.json');
const jsPath = resolve(root, 'public/data/demo-data.js');
await mkdir(dirname(rawPath), { recursive: true });
await writeFile(rawPath, JSON.stringify(raw));

const meta = {
  label,
  lat,
  lon,
  radius,
  mirror: res.mirror,
  osmTimestamp: raw.osm3s?.timestamp_osm_base ?? null,
  capturedAt: new Date().toISOString(),
  stats: model.stats,
};
await writeFile(
  jsPath,
  `/* 自动生成：node scripts/fetch-snapshot.mjs ${lat} ${lon} ${radius} ${label} */\n` +
    `window.__NEARBY_BUS_DEMO__ = ${JSON.stringify({ meta, raw: compactRaw(raw) })};\n`,
);

console.log('[snapshot] 统计:', model.stats);
console.log('[snapshot] 站点:');
for (const s of model.stops.slice(0, 12)) {
  console.log(`   ${String(s.dist).padStart(4)}m  ${s.name}  ← ${s.lines.join(', ') || '无线路'}`);
}
console.log('[snapshot] 线路:');
for (const l of model.lines) {
  console.log(
    `   ${colors.get(l.key)}  ${l.badge.padEnd(6)} ${l.title.padEnd(10)} 方向 ${l.dirs.length}  段 ${String(l.segments.length).padStart(3)}  站 ${l.stopKeys.length}`,
  );
}
console.log(`[snapshot] 已写入 ${rawPath} 与 ${jsPath}`);
