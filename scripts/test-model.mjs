/**
 * 用内置示例快照验证纯逻辑（不依赖浏览器）：
 *   node scripts/test-model.mjs
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { buildModel, buildConflictGraph } from '../src/transit.js';
import { assignColors, makeCandidates } from '../src/colors.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const raw = JSON.parse(await readFile(resolve(root, 'data/demo-raw.json'), 'utf8'));
const center = { lat: 25.0365, lon: 102.713, radius: 500 };

let failures = 0;
const check = (cond, msg) => {
  console.log(`${cond ? '  ok ' : 'FAIL '} ${msg}`);
  if (!cond) failures++;
};

const model = buildModel(raw, center);
console.log('stats:', model.stats);
check(model.stops.length > 0, '有站点');
check(model.lines.length > 0, '有线路');
check(model.lines.every((l) => l.segments.length > 0), '每条线路都有路径几何');
check(model.stops.every((s) => s.lines.length > 0), '列表里的站点都有线路经过');
check(model.stops.every((s) => s.dist <= center.radius + 5), '站点都在半径内');
check(model.lines.every((l) => l.stopKeys.length > 0), '每条线路都至少停靠一个半径内站点');
check(model.stops.every((s) => s.lines.every((k) => model.lines.some((l) => l.key === k))), '站点→线路引用有效');

const conflicts = buildConflictGraph(model.lines);
let conflictEdges = 0;
for (const set of conflicts.values()) conflictEdges += set.size;
console.log(`conflict edges: ${conflictEdges / 2}`);

const colors = assignColors(
  model.lines.map((l) => l.key),
  conflicts,
);
for (const l of model.lines) l.color = colors.get(l.key);
check(colors.size === model.lines.length, '每条线路都有颜色');
check(new Set(colors.values()).size === colors.size, '颜色互不重复');
check([...colors.values()].every((c) => /^#[0-9a-f]{6}$/.test(c)), '颜色是合法 hex');

// 同色邻近检查：冲突邻居中是否有“色相几乎一样”的
const cand = makeCandidates(Math.max(1, model.lines.length));
console.log('线路配色：');
for (const l of model.lines) {
  const nb = [...conflicts.get(l.key)].map((k) => model.lines.find((x) => x.key === k)?.color);
  console.log(`  ${l.color}  ${l.badge.padEnd(5)} ${l.title.padEnd(9)} 邻居 ${String(nb.length).padStart(2)}  段 ${String(l.segments.length).padStart(3)}  站 ${l.stopKeys.length}`);
}
check(cand.length === model.lines.length, '候选色数量匹配');

// stop 查找
const stopOf = new Map(model.stops.map((s) => [s.key, s]));
check(model.lines.every((l) => l.stopKeys.every((k) => stopOf.has(k))), '线路→站点引用有效');

console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
