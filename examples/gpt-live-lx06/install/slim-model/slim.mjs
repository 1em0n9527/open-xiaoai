// 精简 ONNX 模型的登记信息，让 onnxruntime 少占内存。权重和计算步骤的内容不变。
// 用法：node slim.mjs <输入.onnx> <输出.onnx> [要固定为 1 的维度名，如 N]
// 1. 内部名字改成不超过 15 个字符（C++ 短字符串不另占内存）；2. 去掉步骤名和中间形状说明；3. 固定维度后，引擎启动时会自己折叠掉算形状的步骤
import { readFileSync, writeFileSync } from 'node:fs';
const [, , src, dst, fixed] = process.argv;
const varint = (n) => { const o = []; while (n > 127) { o.push((n % 128) | 128); n = Math.floor(n / 128); } o.push(n); return Buffer.from(o); };
function F(b) {
  const out = []; let p = 0;
  const rd = () => { let v = 0, m = 1, c; do { c = b[p++]; v += (c & 127) * m; m *= 128; } while (c & 128); return v; };
  while (p < b.length) {
    const s = p, k = rd(), t = k & 7; let c = p;
    if (t === 0) rd(); else if (t === 1) p += 8; else if (t === 5) p += 4;
    else if (t === 2) { const n = rd(); c = p; p += n; } else throw new Error('bad wire type ' + t);
    if (p > b.length) throw new Error('truncated');
    out.push({ id: k >>> 3, t, raw: b.subarray(s, p), body: b.subarray(c, p) });
  }
  return out;
}
const ld = (f, body) => Buffer.concat([varint(f * 8 + 2), varint(body.length), Buffer.from(body)]);
const map = (b, fn) => Buffer.concat(F(b).map((f) => fn(f) ?? f.raw));
const m = readFileSync(src), graph = F(F(m).find((f) => f.id === 7).body);
const nameOf = (b, id) => F(b).find((f) => f.id === id)?.body.toString() ?? '';
const keep = new Set(graph.filter((f) => f.id === 11 || f.id === 12).map((f) => nameOf(f.body, 1)));
const names = new Map();
const short = (s) => {
  if (s === '' || keep.has(s)) return s;
  if (!names.has(s)) names.set(s, '~' + names.size.toString(36));
  return names.get(s);
};
let dims = 0;
const fixDims = (v) => (fixed ? map(v, (a) => a.id === 2 ? ld(2, map(a.body, (tt) => tt.id === 1 ? ld(1, map(tt.body, (sh) => sh.id === 2 ? ld(2, map(sh.body, (d) => {
  if (d.id !== 1 || !F(d.body).some((x) => x.id === 2 && x.body.toString() === fixed)) return null;
  dims++; return ld(1, Buffer.from([8, 1]));
})) : null)) : null)) : null) : v);
const count = { nodes: 0 };
const g = Buffer.concat(graph.map((f) => {
  if (f.id === 1) {
    count.nodes++;
    return ld(1, map(f.body, (x) => {
      if (x.id === 1 || x.id === 2) return ld(x.id, Buffer.from(short(x.body.toString())));
      if (x.id === 3 || x.id === 6) return Buffer.alloc(0);
      if (x.id === 5 && F(x.body).some((a) => a.id === 6 || a.id === 11)) throw new Error('有子图，不支持');
      return null;
    }));
  }
  if (f.id === 5) return ld(5, map(f.body, (x) => (x.id === 8 ? ld(8, Buffer.from(short(x.body.toString()))) : x.id === 12 ? Buffer.alloc(0) : null)));
  if (f.id === 11 || f.id === 12) return ld(f.id, fixDims(f.body));
  if (f.id === 13 || f.id === 10 || f.id === 14) return Buffer.alloc(0);
  return f.raw;
}));
const out = map(m, (f) => (f.id === 7 ? ld(7, g) : null));
writeFileSync(dst, out);
// 核对：步骤的种类、顺序、参数、连接关系和权重都和原来一样
const canon = (file) => { const n = new Map(), c = (s) => (s === '' || keep.has(s) ? s : (n.has(s) || n.set(s, n.size), '#' + n.get(s))), r = [];
  for (const f of F(F(file).find((x) => x.id === 7).body)) {
    if (f.id === 1) r.push(F(f.body).filter((x) => x.id !== 3 && x.id !== 6).map((x) => (x.id < 3 ? x.id + c(x.body.toString()) : x.raw.toString('latin1'))).join('|'));
    if (f.id === 5) r.push('W' + F(f.body).filter((x) => x.id !== 12).map((x) => (x.id === 8 ? c(x.body.toString()) : x.raw.toString('latin1'))).join('|'));
  } return r.join('\n'); };
if (canon(m) !== canon(out)) throw new Error('核对不一致');
console.log(`${src}: ${count.nodes} 个步骤，${names.size} 个名字改短，固定 ${dims} 个维度，${m.length} → ${out.length} 字节，核对一致`);
