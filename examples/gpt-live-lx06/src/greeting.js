// 用当前音色录一句开场白，存成 greeting.pcm，给音箱直连版喊醒后立刻播放：node src/greeting.js [输出文件]
// 会打一通几秒的电话（不到 1 美分）。换了 VOICE 要重新录。
import { writeFileSync } from 'node:fs';
import { loadConfig } from './config.js';
import { LiveSession } from './live.js';
import { isLoud } from './audio.js';

process.loadEnvFile('.env');
const out = process.argv[2] || 'greeting.pcm';
const live = new LiveSession(loadConfig());
const chunks = [];
let text = '';
let quiet = 0;
let heard = false;
live.on('aiText', (t) => (text += t));
live.on('error', (e) => console.error(e.message));
live.on('audio', (pcm) => {
  const loud = isLoud(pcm);
  heard ||= loud;
  if (!heard) return;
  chunks.push(pcm);
  quiet = loud ? 0 : quiet + pcm.length / 32;
  if (quiet >= 900) live.close();
});
live.on('closed', () => {
  const all = Buffer.concat(chunks);
  const pcm = all.subarray(0, all.length - Math.max(0, quiet - 100) * 32);
  if (!pcm.length || pcm.length > 5 * 32000) {
    console.error(`没录好（${(pcm.length / 32000).toFixed(1)} 秒），请重试`);
    process.exit(1);
  }
  writeFileSync(out, pcm);
  console.log(`已保存 ${out}：${(pcm.length / 32000).toFixed(1)} 秒，“${text.trim()}”`);
  process.exit(0);
});
await live.start();
setInterval(() => live.sendAudio(Buffer.alloc(1920)), 60);
setTimeout(() => live.close(), 12000);
