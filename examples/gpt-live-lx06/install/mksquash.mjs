// Minimal squashfs 4.0 (xz) image builder: node mksquash.mjs out.img block name=path ...
import fs from 'node:fs'; import { spawn } from 'node:child_process';
const [out, blk, ...args] = process.argv.slice(2); const B = +blk;
const xz = (b) => new Promise((res, rej) => { const p = spawn('xz', ['--format=xz', '--check=crc32', `--lzma2=preset=9e,dict=${B}`, '-c', '-T1']); const o = []; p.stdout.on('data', (d) => o.push(d)); p.on('error', rej); p.on('close', (c) => c ? rej(new Error('xz ' + c)) : res(Buffer.concat(o))); p.stdin.end(b); });
const files = args.map((a) => { const i = a.indexOf('='); return { name: a.slice(0, i), data: fs.readFileSync(a.slice(i + 1)) }; }).sort((a, b) => (a.name < b.name ? -1 : 1));
const parts = [Buffer.alloc(96)]; let pos = 96; const put = (b) => { parts.push(b); pos += b.length; };
for (const f of files) {
  const src = []; for (let i = 0; i < f.data.length; i += B) src.push(f.data.subarray(i, i + B));
  const done = new Array(src.length); let k = 0;
  await Promise.all([0, 1, 2].map(async () => { while (k < src.length) { const i = k++; const c = await xz(src[i]); done[i] = c.length < src[i].length ? [c, c.length] : [src[i], src[i].length | (1 << 24)]; } }));
  f.start = pos; f.sizes = done.map((d) => d[1]); for (const [b] of done) put(b);
}
const now = Math.floor(Date.now() / 1000);
const head = (type, mode, ino) => { const b = Buffer.alloc(16); b.writeUInt16LE(type, 0); b.writeUInt16LE(mode, 2); b.writeUInt32LE(now, 8); b.writeUInt32LE(ino, 12); return b; };
const inodes = []; let ioff = 0; const dir = [];
const dh = Buffer.alloc(12); dh.writeUInt32LE(files.length - 1, 0); dh.writeUInt32LE(1, 8); dir.push(dh);
files.forEach((f, n) => {
  const b = Buffer.alloc(16 + f.sizes.length * 4); b.writeUInt32LE(f.start, 0); b.writeUInt32LE(0xffffffff, 4); b.writeUInt32LE(f.data.length, 12); f.sizes.forEach((s, i) => b.writeUInt32LE(s, 16 + i * 4));
  const node = Buffer.concat([head(2, 0o755, n + 1), b]); const e = Buffer.alloc(8); e.writeUInt16LE(ioff, 0); e.writeInt16LE(n, 2); e.writeUInt16LE(2, 4); e.writeUInt16LE(f.name.length - 1, 6); dir.push(e, Buffer.from(f.name)); inodes.push(node); ioff += node.length;
});
const dirb = Buffer.concat(dir); const r = Buffer.alloc(16); r.writeUInt32LE(2, 4); r.writeUInt16LE(dirb.length + 3, 8); r.writeUInt32LE(files.length + 2, 12);
const rootOff = ioff; inodes.push(Buffer.concat([head(1, 0o755, files.length + 1), r]));
const meta = (b) => { if (b.length > 8192) throw new Error('metadata too big'); const h = Buffer.alloc(2); h.writeUInt16LE(b.length | 0x8000); return Buffer.concat([h, b]); };
const inoT = pos; put(meta(Buffer.concat(inodes))); const dirT = pos; put(meta(dirb)); const fragT = pos; const idB = pos; put(meta(Buffer.alloc(4)));
const idT = pos; const ix = Buffer.alloc(8); ix.writeBigUInt64LE(BigInt(idB)); put(ix);
const s = parts[0]; s.write('hsqs', 0, 'latin1'); s.writeUInt32LE(files.length + 1, 4); s.writeUInt32LE(now, 8); s.writeUInt32LE(B, 12); s.writeUInt16LE(4, 20); s.writeUInt16LE(Math.log2(B), 22); s.writeUInt16LE(0x1 | 0x10 | 0x200, 24); s.writeUInt16LE(1, 26); s.writeUInt16LE(4, 28);
[[32, rootOff], [40, pos], [48, idT], [64, inoT], [72, dirT], [80, fragT]].forEach(([o, v]) => s.writeBigUInt64LE(BigInt(v), o)); s.fill(0xff, 56, 64); s.fill(0xff, 88, 96);
if (pos % 4096) put(Buffer.alloc(4096 - (pos % 4096))); fs.writeFileSync(out, Buffer.concat(parts)); console.log(out, pos);
