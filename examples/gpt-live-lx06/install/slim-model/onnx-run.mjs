// 极简 ONNX 解释器，只支持唤醒模型用到的运算。用来提前算好固定的步骤，并核对精简前后的结果。
import { readFileSync } from 'node:fs';
export const varint = (n) => { n = BigInt.asUintN(64, BigInt(n)); const o = []; while (n > 127n) { o.push(Number(n & 127n) | 128); n >>= 7n; } o.push(Number(n)); return Buffer.from(o); };
export const ld = (f, b) => Buffer.concat([varint(f * 8 + 2), varint(b.length), b]);
export function F(b) {
  const o = []; let p = 0;
  const rd = () => { let v = 0n, s = 0n, c; do { c = b[p++]; v |= BigInt(c & 127) << s; s += 7n; } while (c & 128); return Number(BigInt.asIntN(64, v)); };
  while (p < b.length) { const s = p, k = rd(), t = k & 7; let c = p, v; if (t === 0) v = rd(); else if (t === 1) p += 8; else if (t === 5) p += 4; else if (t === 2) { const n = rd(); c = p; p += n; } else throw new Error('wire ' + t); o.push({ id: k >>> 3, t, v, raw: b.subarray(s, p), body: b.subarray(c, p) }); }
  return o;
}
const ints = (fs) => fs.flatMap((f) => { if (f.t === 0) return [f.v]; const r = []; let p = 0; const b = f.body; while (p < b.length) { let v = 0n, s = 0n, c; do { c = b[p++]; v |= BigInt(c & 127) << s; s += 7n; } while (c & 128); r.push(Number(BigInt.asIntN(64, v))); } return r; });
const TA = { 1: Float32Array, 2: Uint8Array, 3: Int8Array, 6: Int32Array, 7: Float64Array, 9: Uint8Array };
export const T = (t, d, v) => ({ t, d, v: v instanceof TA[t] ? v : TA[t].from(v) });
const size = (d) => d.reduce((a, b) => a * b, 1);
export function readTensor(b) {
  const f = F(b), g = (i) => f.filter((x) => x.id === i), t = g(2)[0].v, d = ints(g(1)), raw = g(9)[0]?.body; let v;
  if (raw) { const c = new Uint8Array(raw).buffer; v = t === 7 ? Float64Array.from(new BigInt64Array(c), Number) : new TA[t](c); }
  else v = t === 1 ? g(4).flatMap((x) => { const r = []; for (let i = 0; i < x.body.length; i += 4) r.push(x.body.readFloatLE(i)); return r; }) : ints(t === 7 ? g(7) : g(5));
  if (v.length !== size(d)) throw new Error('tensor size'); return T(t, d, v);
}
export const writeTensor = (name, x) => Buffer.concat([...x.d.flatMap((n) => [varint(8), varint(n)]), varint(16), varint(x.t), ld(8, Buffer.from(name)), ld(9, x.t === 7 ? Buffer.from(BigInt64Array.from(x.v, (n) => (n >= 2 ** 63 ? 2n ** 63n - 1n : BigInt(n))).buffer) : Buffer.from(x.v.buffer, x.v.byteOffset, x.v.byteLength))]);
export function load(file) {
  const model = readFileSync(file), top = F(model), graph = F(top.find((f) => f.id === 7).body), s = (x) => x.body.toString();
  const init = new Map(), nodes = [], inputs = [], outputs = [];
  for (const f of graph) {
    if (f.id === 5) init.set(s(F(f.body).find((x) => x.id === 8)), readTensor(f.body));
    if (f.id === 11 || f.id === 12) { const q = F(f.body), tt = F(F(q.find((x) => x.id === 2).body).find((x) => x.id === 1).body); (f.id === 11 ? inputs : outputs).push({ name: s(q[0]), t: tt.find((x) => x.id === 1).v, d: F(tt.find((x) => x.id === 2).body).map((d) => F(d.body)[0]).map((z) => (z?.id === 1 ? z.v : s(z ?? { body: '' }))) }); }
    if (f.id === 1) { const q = F(f.body), a = {}; for (const x of q.filter((y) => y.id === 5)) { const z = F(x.body), g = (i) => z.filter((y) => y.id === i), k = s(g(1)[0]); a[k] = g(5)[0] ? readTensor(g(5)[0].body) : g(8)[0] ? ints(g(8)) : g(3)[0] ? g(3)[0].v : g(2)[0] ? g(2)[0].body.readFloatLE(0) : 0; } nodes.push({ op: s(q.find((x) => x.id === 4)), i: q.filter((x) => x.id === 1).map(s), o: q.filter((x) => x.id === 2).map(s), a, raw: f.raw }); }
  }
  return { model, top, graph, init, nodes, inputs, outputs };
}
const strides = (d) => { const r = Array(d.length); let k = 1; for (let i = d.length - 1; i >= 0; i--) { r[i] = k; k *= d[i]; } return r; };
const bshape = (...ds) => { const n = Math.max(...ds.map((d) => d.length)), r = []; for (let i = 0; i < n; i++) { let m = 1; for (const d of ds) { const x = d[i - n + d.length] ?? 1; if (x !== 1) { if (m !== 1 && m !== x) throw new Error('broadcast ' + JSON.stringify(ds)); m = x; } } r.push(m); } return r; };
const bidx = (d, out) => { const st = strides(d), n = out.length, s = out.map((_, i) => { const j = i - n + d.length; return j >= 0 && d[j] !== 1 ? st[j] : 0; }), N = size(out), ix = new Int32Array(N), c = Array(n).fill(0); let p = 0; for (let k = 0; k < N; k++) { ix[k] = p; for (let i = n - 1; i >= 0; i--) { p += s[i]; if (++c[i] < out[i]) break; p -= s[i] * out[i]; c[i] = 0; } } return ix; };
const bin = (t, fn) => (a, b) => { const d = bshape(a.d, b.d), N = size(d), r = new TA[t ?? a.t](N), x = bidx(a.d, d), y = bidx(b.d, d); for (let i = 0; i < N; i++) r[i] = fn(a.v[x[i]], b.v[y[i]]); return T(t ?? a.t, d, r); };
const un = (fn) => (a) => T(a.t, a.d, a.v.map(fn));
const ax = (a, n) => (a < 0 ? a + n : a);
const even = (x) => { const f = Math.floor(x), r = x - f; return r > 0.5 || (r === 0.5 && f % 2) ? f + 1 : f; };
function matmul(a, b, mk, get) {
  const ad = a.d.length === 1 ? [1, ...a.d] : a.d, bd = b.d.length === 1 ? [...b.d, 1] : b.d, [m, k] = ad.slice(-2), [k2, n] = bd.slice(-2); if (k !== k2) throw new Error('matmul');
  const lead = bshape(ad.slice(0, -2), bd.slice(0, -2)), L = size(lead), A = bidx(ad.slice(0, -2), lead), B = bidx(bd.slice(0, -2), lead), r = mk(L * m * n);
  for (let l = 0; l < L; l++) for (let i = 0; i < m; i++) for (let j = 0; j < n; j++) { let s = 0; for (let q = 0; q < k; q++) s += get(a.v[A[l] * m * k + i * k + q], b.v[B[l] * k * n + q * n + j], j); r[l * m * n + i * n + j] = s; }
  return [[...lead, ...(a.d.length === 1 ? [] : [m]), ...(b.d.length === 1 ? [] : [n])], r];
}
const reduce = (x, axes, mean, keep) => { const n = x.d.length, A = new Set(axes.map((a) => ax(a, n))), kd = x.d.map((v, i) => (A.has(i) ? 1 : v)), r = new Float64Array(size(kd)), ix = bidx(kd, x.d); x.v.forEach((v, i) => { r[ix[i]] += v; }); const c = x.v.length / r.length; return T(x.t, keep ? kd : kd.filter((_, i) => !A.has(i)), mean ? r.map((v) => v / c) : r); };
function gather(x, i, a) { a = ax(a, x.d.length); const pre = size(x.d.slice(0, a)), post = size(x.d.slice(a + 1)), n = i.v.length, r = new TA[x.t](pre * n * post); for (let p = 0; p < pre; p++) for (let k = 0; k < n; k++) { const s = (p * x.d[a] + ax(i.v[k], x.d[a])) * post; r.set(x.v.subarray(s, s + post), (p * n + k) * post); } return T(x.t, [...x.d.slice(0, a), ...i.d, ...x.d.slice(a + 1)], r); }
export const ops = {
  Constant: (_, a) => a.value, Shape: ([x]) => T(7, [x.d.length], x.d), Add: ([a, b]) => bin(null, (x, y) => x + y)(a, b), Sub: ([a, b]) => bin(null, (x, y) => x - y)(a, b), Mul: ([a, b]) => bin(null, (x, y) => x * y)(a, b),
  Div: ([a, b]) => bin(null, a.t === 1 ? (x, y) => x / y : (x, y) => Math.trunc(x / y))(a, b), Pow: ([a, b]) => bin(null, Math.pow)(a, b), Max: ([a, b]) => bin(null, Math.max)(a, b), Equal: ([a, b]) => bin(9, (x, y) => +(x === y))(a, b), LessOrEqual: ([a, b]) => bin(9, (x, y) => +(x <= y))(a, b),
  Abs: ([x]) => un(Math.abs)(x), Neg: ([x]) => un((v) => -v)(x), Exp: ([x]) => un(Math.exp)(x), Log: ([x]) => un(Math.log)(x), Tanh: ([x]) => un(Math.tanh)(x), Sigmoid: ([x]) => un((v) => 1 / (1 + Math.exp(-v)))(x),
  Cast: ([x], a) => T(a.to, x.d, a.to === 9 ? Array.from(x.v, (v) => +(v !== 0)) : a.to === 1 ? x.v : Array.from(x.v, Math.trunc)),
  Concat: (xs, a) => { const k = ax(a.axis, xs[0].d.length), pre = size(xs[0].d.slice(0, k)), d = [...xs[0].d]; d[k] = xs.reduce((s, x) => s + x.d[k], 0); const r = new TA[xs[0].t](size(d)); let o = 0; for (let p = 0; p < pre; p++) for (const x of xs) { const n = x.v.length / pre; r.set(x.v.subarray(p * n, p * n + n), o); o += n; } return T(xs[0].t, d, r); },
  ConstantOfShape: ([s], a) => { const v = a.value ?? T(1, [1], [0]); return T(v.t, [...s.v], new TA[v.t](size([...s.v])).fill(v.v[0])); },
  Expand: ([x, s]) => { const d = bshape(x.d, [...s.v]), ix = bidx(x.d, d); return T(x.t, d, new TA[x.t](ix.length).map((_, i) => x.v[ix[i]])); },
  Gather: ([x, i], a) => gather(x, i, a.axis ?? 0),
  GatherElements: ([x, i], a) => { const k = ax(a.axis ?? 0, x.d.length), s = strides(x.d), is = strides(i.d); return T(x.t, i.d, new TA[x.t](i.v.length).map((_, n) => { let p = 0, r = n; for (let q = 0; q < i.d.length; q++) { const c = Math.floor(r / is[q]); r -= c * is[q]; p += (q === k ? ax(i.v[n], x.d[k]) : c) * s[q]; } return x.v[p]; })); },
  MatMul: ([a, b]) => T(1, ...matmul(a, b, (n) => new Float32Array(n), (x, y) => x * y)),
  MatMulInteger: ([a, b, za, zb]) => { const z = za?.v[0] ?? 0, w = zb?.v ?? [0]; return T(6, ...matmul(a, b, (n) => new Int32Array(n), (x, y, j) => (x - z) * (y - (w.length > 1 ? w[j] : w[0])))); },
  DynamicQuantizeLinear: ([x]) => { let lo = 0, hi = 0; for (const v of x.v) { if (v < lo) lo = v; if (v > hi) hi = v; } const s = Math.fround((hi - lo) / 255) || 1, z = Math.min(255, Math.max(0, even(Math.fround(-lo / s)))); return [T(2, x.d, x.v.length ? Uint8Array.from(x.v, (v) => Math.min(255, Math.max(0, even(Math.fround(v / s)) + z))) : []), T(1, [], [s]), T(2, [], [z])]; },
  Range: ([a, b, c]) => { const r = []; for (let i = 0; i < Math.max(0, Math.ceil((b.v[0] - a.v[0]) / c.v[0])); i++) r.push(a.v[0] + i * c.v[0]); return T(a.t, [r.length], r); },
  ReduceMean: ([x], a) => reduce(x, a.axes, true, a.keepdims ?? 1), ReduceSum: ([x, s], a) => reduce(x, [...s.v], false, a.keepdims ?? 1),
  Reshape: ([x, s]) => { const d = [...s.v].map((n, i) => (n === 0 ? x.d[i] : n)), k = d.indexOf(-1); if (k >= 0) d[k] = x.v.length / -size(d); if (size(d) !== x.v.length) throw new Error('reshape ' + x.d + ' -> ' + [...s.v]); return T(x.t, d, x.v); },
  Slice: ([x, s, e, a, p]) => { let r = x; s.v.forEach((b, i) => { const k = ax(a ? a.v[i] : i, x.d.length), st = p ? p.v[i] : 1, n = x.d[k]; let en = e.v[i]; const ix = []; const cl = (v, lo, hi) => Math.min(hi, Math.max(lo, v < 0 ? v + n : v)); if (st > 0) { en = cl(en, 0, n); for (let q = cl(b, 0, n); q < en; q += st) ix.push(q); } else { en = en < -n ? -1 : cl(en, -1, n - 1); for (let q = cl(b, 0, n - 1); q > en; q += st) ix.push(q); } r = gather(r, T(7, [ix.length], ix), k); }); return r; },
  Softmax: ([x], a) => { const k = ax(a.axis ?? -1, x.d.length), kd = x.d.map((v, i) => (i === k ? 1 : v)), ix = bidx(kd, x.d), m = new Float64Array(size(kd)).fill(-Infinity), s = new Float64Array(m.length); x.v.forEach((v, i) => { m[ix[i]] = Math.max(m[ix[i]], v); }); x.v.forEach((v, i) => { s[ix[i]] += Math.exp(v - m[ix[i]]); }); return T(1, x.d, x.v.map((v, i) => Math.exp(v - m[ix[i]]) / s[ix[i]])); },
  GreaterOrEqual: ([a, b]) => bin(9, (x, y) => +(x >= y))(a, b), Clip: ([x, a, b]) => un((v) => Math.min(b?.v[0] ?? Infinity, Math.max(a?.v[0] ?? -Infinity, v)))(x), Relu: ([x]) => un((v) => Math.max(0, v))(x), Squeeze: ([x, a]) => { const A = [...a.v].map((v) => ax(v, x.d.length)); return T(x.t, x.d.filter((_, i) => !A.includes(i)), x.v); }, Identity: ([x]) => x,
  Tile: ([x, r]) => { let y = x; r.v.forEach((n, k) => { if (n !== 1) y = ops.Concat(Array(n).fill(y), { axis: k }); }); return y; },
  Transpose: ([x], a) => { const p = a.perm, s = strides(x.d), d = p.map((i) => x.d[i]), q = p.map((i) => s[i]), N = x.v.length, r = new TA[x.t](N), c = Array(d.length).fill(0); let o = 0; for (let i = 0; i < N; i++) { r[i] = x.v[o]; for (let k = d.length - 1; k >= 0; k--) { o += q[k]; if (++c[k] < d[k]) break; o -= q[k] * d[k]; c[k] = 0; } } return T(x.t, d, r); },
  Unsqueeze: ([x, a]) => { const n = x.d.length + a.v.length, A = new Set([...a.v].map((v) => ax(v, n))), d = []; let k = 0; for (let i = 0; i < n; i++) d.push(A.has(i) ? 1 : x.d[k++]); return T(x.t, d, x.v); },
  Where: ([c, a, b]) => { const d = bshape(c.d, a.d, b.d), i = bidx(c.d, d), j = bidx(a.d, d), k = bidx(b.d, d); return T(a.t, d, new TA[a.t](i.length).map((_, n) => (c.v[i[n]] ? a.v[j[n]] : b.v[k[n]]))); },
  Conv: ([x, w, b], a) => { const one = x.d.length === 3, D = (v, k) => (one ? [k, ...v] : v), [C, H, W] = one ? [x.d[1], 1, x.d[2]] : x.d.slice(1), [oc, ic, kh, kw] = one ? [w.d[0], w.d[1], 1, w.d[2]] : w.d, g = a.group ?? 1, [sh, sw] = D(a.strides, 1), [dh, dw] = D(a.dilations, 1), P = one ? [0, a.pads[0], 0, a.pads[1]] : a.pads, oh = Math.floor((H + P[0] + P[2] - dh * (kh - 1) - 1) / sh) + 1, ow = Math.floor((W + P[1] + P[3] - dw * (kw - 1) - 1) / sw) + 1, r = new Float32Array(oc * oh * ow), cg = oc / g; if (x.d[0] !== 1) throw new Error('batch');
    for (let o = 0; o < oc; o++) { const base = Math.floor(o / cg) * ic; for (let i = 0; i < oh; i++) for (let j = 0; j < ow; j++) { let s = b ? b.v[o] : 0; for (let c = 0; c < ic; c++) for (let m = 0; m < kh; m++) { const y = i * sh + m * dh - P[0]; if (y < 0 || y >= H) continue; for (let n = 0; n < kw; n++) { const z = j * sw + n * dw - P[1]; if (z >= 0 && z < W) s += x.v[((base + c) * H + y) * W + z] * w.v[((o * ic + c) * kh + m) * kw + n]; } } r[(o * oh + i) * ow + j] = s; } } return T(1, one ? [1, oc, ow] : [1, oc, oh, ow], r); },
};
export function run(m, feeds, each) {
  const env = new Map([...m.init, ...feeds]); env.set('', undefined);
  for (const n of m.nodes) { const x = n.i.map((k) => { if (k && !env.has(k)) throw new Error('missing ' + k); return env.get(k); }); let r; try { r = ops[n.op](x, n.a); } catch (e) { e.message = `${n.op} ${n.o[0]}: ${e.message}`; throw e; } r = Array.isArray(r) ? r : [r]; n.o.forEach((k, i) => env.set(k, r[i])); each?.(n, x, r); }
  return env;
}
