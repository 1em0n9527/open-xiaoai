import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { networkInterfaces } from 'node:os';
import { loadConfig } from './config.js';
import { Bridge } from './bridge.js';
import { XiaoAiSpeaker } from './speaker.js';
import { BrowserMic } from './mic.js';

const envFile = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

let config;
try {
  config = loadConfig();
} catch (e) {
  console.error(`❌ ${e.message}`);
  process.exit(1);
}

const mic = process.argv[2] === 'mic';
if (mic) {
  config.port = 4400;
  config.fullDuplex = true; // 浏览器自带回声消除
}
const speaker = mic ? new BrowserMic(config) : new XiaoAiSpeaker(config);
const bridge = new Bridge(speaker, config);

try {
  await speaker.listen();
} catch (e) {
  console.error(`❌ 端口 ${config.port} 启动失败：${e.message}`);
  process.exit(1);
}

if (mic) {
  console.log(`🎙️ 用浏览器打开 http://localhost:${config.port}`);
} else {
  const ips = Object.values(networkInterfaces()).flat().filter((i) => i.family === 'IPv4' && !i.internal);
  console.log('🔊 等待音箱连接。音箱里的 server.txt 填下面与音箱同网段的地址：');
  for (const i of ips) console.log(`   ws://${i.address}:${config.port}`);
  if (!config.speakerIp) console.warn('⚠️ 没设置 SPEAKER_IP，局域网内任何设备都能连接');
  console.log(`   连上后说：“小爱同学，${config.startPhrases[0]}”`);
  if (config.wakeWords.length) console.log(`   音箱装了唤醒词组件的话，也可以直接喊：“${config.wakeWords.join('”“')}”`);
  console.log(`   英语课：“小爱同学，${config.english.startPhrases[0]}”${config.english.wakeWords.length ? `，或喊“${config.english.wakeWords.join('”“')}”` : ''}`);
}

let stopping = false;
process.on('SIGINT', () => {
  if (stopping) process.exit(1); // 再按一次强制退出
  stopping = true;
  bridge.end('程序退出');
  const wait = setInterval(() => {
    if (bridge.state !== 'idle' || bridge.saving) return;
    clearInterval(wait);
    speaker.stop();
    process.exit(0);
  }, 100);
});
