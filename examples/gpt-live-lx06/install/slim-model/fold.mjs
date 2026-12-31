// 把只和形状有关、每次结果都一样的步骤提前算好：node fold.mjs <输入.onnx> <输出.onnx>。只适合每次只处理一路声音（N=1）
import { writeFileSync } from 'node:fs';
import { load, run, T, ld, F, writeTensor, ops } from './onnx-run.mjs';
const [, , src, dst] = process.argv, m = load(src), size = (d) => d.reduce((a, b) => a * b, 1);
const feeds = (seed) => new Map(m.inputs.map((i) => { const d = i.d.map((x) => (typeof x === 'number' ? x : 1)); let s = seed; const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648 - 0.5; }; return [i.name, T(i.t, d, Array.from({ length: size(d) }, () => (i.t === 7 ? seed % 3 * 64 : i.name === 'x' ? rnd() * 12 - 6 : rnd())))]; }));
const known = new Set(m.init.keys()), values = new Map(m.init), shapeArg = { Reshape: [1], Expand: [1], Slice: [1, 2, 3, 4], Tile: [1], Range: [0, 1, 2], ConstantOfShape: [0], Unsqueeze: [1], ReduceSum: [1] };
run(m, feeds(7), (n, x, r) => {
  for (const k of shapeArg[n.op] ?? []) if (n.i[k] && !known.has(n.i[k])) throw new Error(`${n.op} 的形状会变：${n.o[0]}`);
  if (n.op === 'Constant' || n.op === 'Shape' || n.i.every((k) => k === '' || known.has(k))) { n.fixed = true; n.o.forEach((k, i) => { known.add(k); values.set(k, r[i]); }); }
});
const outs = new Set(m.outputs.map((o) => o.name)), live = m.nodes.filter((n) => !n.fixed || n.o.some((o) => outs.has(o))), need = new Set(outs), kept = [];
for (const n of live.reverse()) if (n.o.some((o) => need.has(o))) { n.i.forEach((k) => need.add(k)); kept.unshift(n); }
const made = new Set(kept.flatMap((n) => n.o)), add = [...need].filter((k) => values.has(k) && !m.init.has(k) && !made.has(k));
// 内容相同的常数只留一份
const first = new Map(), alias = new Map();
for (const k of [...m.init.keys(), ...add]) if (need.has(k)) { const id = writeTensor('', values.get(k)).toString('latin1'); if (first.has(id)) alias.set(k, first.get(id)); else first.set(id, k); }
const relink = (n) => ld(1, Buffer.concat(F(F(n.raw)[0].body).map((x) => (x.id === 1 && alias.has(x.body.toString()) ? ld(1, Buffer.from(alias.get(x.body.toString()))) : x.raw))));
const g = [...kept.map(relink), ...m.graph.filter((f) => ![1, 5, 13].includes(f.id)).map((f) => f.raw), ...[...m.init.keys(), ...add].filter((k) => need.has(k) && !alias.has(k)).map((k) => ld(5, writeTensor(k, values.get(k))))];
writeFileSync(dst, Buffer.concat(m.top.map((f) => (f.id === 7 ? ld(7, Buffer.concat(g)) : f.raw))));
const m2 = load(dst); let worst = 0, checked = 0;
for (const seed of [11, 22, 33]) { const f = feeds(seed), a = run(m, f), b = run(m2, f); for (const o of outs) { const x = a.get(o), y = b.get(o); if (x.d.join() !== y.d.join()) throw new Error('形状不同 ' + o); x.v.forEach((v, i) => { worst = Math.max(worst, Math.abs(v - y.v[i])); if (Number.isNaN(v)) throw new Error('NaN'); checked++; }); } }
console.log(`${src}: 步骤 ${m.nodes.length} → ${kept.length}，合并相同常数 ${alias.size} 个，新增固定结果 ${add.length} 个共 ${add.reduce((s, k) => s + values.get(k).v.byteLength, 0) >> 10} KB；3 组输入共比较 ${checked} 个数，最大差 ${worst}`);
const c = {}; kept.forEach((n) => { c[n.op] = (c[n.op] || 0) + 1; }); console.log(Object.entries(c).sort((a, b) => b[1] - a[1]).map((x) => x.join(' ')).join(', '));
