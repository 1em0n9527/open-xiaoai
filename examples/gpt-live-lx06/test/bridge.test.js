import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { Bridge } from '../src/bridge.js';
import { XiaoAiSpeaker } from '../src/speaker.js';
import { BrowserMic } from '../src/mic.js';
import { loadConfig } from '../src/config.js';
import { PacedPlayer } from '../src/audio.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await sleep(10);
  }
  assert.fail(`等不到：${what}`);
}
const tone = (ms) => {
  const b = Buffer.alloc(ms * 32);
  for (let i = 0; i < b.length / 2; i++) b.writeInt16LE(Math.round(8000 * Math.sin(i / 5)), i * 2);
  return b;
};
const loud = (b) => b.some((x) => x !== 0);

const cleanups = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** 按文档的事件格式模拟 GPT-Live */
async function fakeLive({ reject = false, stall = false } = {}) {
  const live = { events: [], audio: [], connections: 0, summaries: [], summary: () => ({}) };
  // 同一地址也提供后台模型接口，和中转站一样
  const http = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    live.summaries.push({ path: req.url, auth: req.headers.authorization, ...JSON.parse(raw) });
    const { code = 200, text = '', status = 'completed' } = await live.summary();
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(code === 200
      ? { status, output: [{ type: 'reasoning' }, { type: 'message', content: [{ type: 'output_text', text }] }] }
      : { error: { message: 'quota' } }));
  });
  const wss = new WebSocketServer({ server: http });
  await new Promise((r) => http.listen(0, '127.0.0.1', r));
  live.url = `ws://127.0.0.1:${http.address().port}/v1/live/sessions`;
  wss.on('connection', (ws, req) => {
    live.connections++;
    live.auth = req.headers.authorization;
    live.send = (o) => ws.send(JSON.stringify(o));
    live.speak = (pcm) => live.send({ type: 'session.output_audio.delta', delta: pcm.toString('base64') });
    live.hear = (delta) => live.send({ type: 'session.input_transcript.delta', delta });
    ws.on('close', () => (live.disconnected = true));
    ws.on('message', (raw) => {
      const e = JSON.parse(raw);
      if (e.type === 'session.input_audio.append') return live.audio.push(Buffer.from(e.audio, 'base64'));
      live.events.push(e);
      if (e.type === 'session.start' && !stall) {
        live.send(reject
          ? { type: 'error', error: { code: 'invalid_model', message: 'no access' } }
          : { type: 'session.started', session: { id: 's1' } });
      }
      if (e.type === 'session.close') live.send({ type: 'session.closed', reason: 'close_requested', usage: { seconds: 12 } });
    });
  });
  cleanups.push(() => { wss.clients.forEach((c) => c.terminate()); wss.close(); http.close(); http.closeAllConnections(); });
  return live;
}

/** 按 open-xiaoai client-rust 源码的消息格式模拟音箱 */
async function fakeSpeaker(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const box = { ws, calls: [], played: [], recording: false };
  ws.on('message', (data, isBinary) => {
    const m = JSON.parse(data);
    if (isBinary) return m.tag === 'play' && box.played.push(Buffer.from(m.bytes));
    const { id, command, payload } = m.Request;
    box.calls.push({ command, payload });
    if (command === 'start_recording') box.recording = true;
    if (command === 'stop_recording') box.recording = false;
    ws.send(JSON.stringify({ Response: { id, code: 0, msg: 'success' } }));
  });
  await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
  box.asr = (text, { is_final = true, is_vad_begin = true } = {}) => ws.send(JSON.stringify({
    Event: { id: 'e', event: 'instruction', data: { NewLine: JSON.stringify({
      header: { dialog_id: 'd', id: 'i', name: 'RecognizeResult', namespace: 'SpeechRecognizer' },
      payload: { is_final, is_vad_begin, results: [{ confidence: 1, text }] },
    }) } },
  }));
  box.wake = () => box.asr('', { is_final: false, is_vad_begin: false });
  box.kws = (data) => ws.send(JSON.stringify({ Event: { id: 'k', event: 'kws', data } }));
  box.mic = (pcm) => ws.send(Buffer.from(JSON.stringify({ id: 'r', tag: 'record', bytes: [...pcm] })));
  box.micV2 = (pcm) => {
    const header = Buffer.from(JSON.stringify({ id: 'r', tag: 'record', data: { seq: 1 } }));
    const head = Buffer.alloc(8);
    head.write('OXS1');
    head.writeUInt32LE(header.length, 4);
    ws.send(Buffer.concat([head, header, pcm]));
  };
  box.count = (c) => box.calls.filter((x) => x.command === c).length;
  cleanups.push(() => ws.terminate());
  return box;
}

async function setup({ env = {}, live: liveOptions } = {}) {
  const live = await fakeLive(liveOptions);
  const config = loadConfig({ OPENAI_API_KEY: 'test-key', LIVE_URL: live.url, ...env });
  config.port = 0;
  config.sayDelayMs = 10;
  const dir = mkdtempSync(join(tmpdir(), 'xiaoai-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  config.english.memoryFile = join(dir, 'memory', 'english.md');
  const speaker = new XiaoAiSpeaker(config);
  const logs = [];
  const bridge = new Bridge(speaker, config, { log: (l) => logs.push(l) });
  await speaker.listen();
  cleanups.push(async () => {
    bridge.end('测试结束');
    await until(() => bridge.state === 'idle' && !bridge.saving, '清理');
    speaker.stop();
  });
  const box = await fakeSpeaker(speaker.port);
  await until(() => speaker.ws, '音箱连接');
  const connect = async () => {
    box.asr('打开聊天。');
    await until(() => bridge.state === 'active', '接通');
  };
  return { live, config, speaker, bridge, box, logs, connect };
}

test('口令接通、双向传音频、说再见挂断', async () => {
  const { live, bridge, box, logs, connect } = await setup();
  box.asr('今天天气怎么样');
  await sleep(100);
  assert.equal(live.connections, 0, '普通指令不应接通');
  assert.equal(box.recording, false);

  await connect();
  assert.equal(live.auth, 'Bearer test-key');
  const { session } = live.events[0];
  assert.deepEqual(session.audio, { format: { type: 'audio/pcm', rate: 16000 }, output: { voice: 'bailin' } });
  assert.equal(session.delegation.type, 'responses');
  assert.equal(session.instructions, readFileSync('prompt.txt', 'utf8').trim());
  assert.equal(box.recording, true);
  assert.equal(box.calls.find((c) => c.command === 'start_play').payload.sample_rate, 16000);

  const voice = tone(60);
  box.mic(voice);
  await until(() => live.audio.length, '麦克风音频');
  assert.deepEqual(live.audio[0], voice);

  const answer = tone(300);
  live.speak(answer);
  await until(() => Buffer.concat(box.played).length === answer.length, '播放');
  assert.deepEqual(Buffer.concat(box.played), answer);

  live.hear('再');
  live.hear('见。');
  await until(() => bridge.state === 'idle', '挂断');
  assert.equal(box.recording, false);
  assert.equal(box.count('stop_play'), 1);
  assert.ok(logs.some((l) => l.includes('12 秒') && l.includes('$0.010')));
});

test('AI 说话时送静音，说完恢复', async () => {
  const { live, box, connect } = await setup();
  await connect();
  live.speak(tone(300));
  await until(() => box.played.length, '开始播放');
  box.mic(tone(60));
  await until(() => live.audio.length === 1, '静音帧');
  assert.equal(loud(live.audio[0]), false);
  assert.equal(live.audio[0].length, 60 * 32);
  await sleep(1000);
  box.mic(tone(60));
  await until(() => live.audio.length === 2, '恢复收音');
  assert.equal(loud(live.audio[1]), true);
});

test('持续输出静音不会一直关麦，也不会挡住闲置断开', async () => {
  const { live, box, bridge, connect } = await setup({ env: { IDLE_SECONDS: '1' } });
  await connect();
  const t = setInterval(() => live.speak(Buffer.alloc(1920)), 60);
  cleanups.push(() => clearInterval(t));
  await sleep(200);
  box.mic(tone(60));
  await until(() => live.audio.length, '收音');
  assert.equal(loud(live.audio[0]), true);
  await until(() => bridge.state === 'idle', '闲置断开');
});

test('喊小爱同学会打断，丢掉旧回答，之后能播新回答', async () => {
  const { live, box, connect } = await setup();
  await connect();
  live.speak(tone(3000));
  await until(() => box.played.length > 3, '播放中');
  box.wake();
  await until(() => live.events.some((e) => e.type === 'session.instructions.append'), '打断指令');
  await until(() => box.count('start_play') === 2, '清空音箱缓冲');
  const before = box.played.length;
  live.speak(tone(120));
  await sleep(200);
  assert.equal(box.played.length, before, '旧回答应丢弃');
  await sleep(700);
  live.speak(tone(120));
  await until(() => box.played.length > before, '新回答');
});

test('喊小丽直接接通，对话中再喊会打断', async () => {
  const { live, bridge, box } = await setup();
  box.kws('Started');
  box.kws({ Keyword: '你好小智' });
  box.wake();
  await sleep(100);
  assert.equal(live.connections, 0, '其他唤醒词和小爱同学不应接通');

  box.kws({ Keyword: '小丽' });
  box.kws({ Keyword: '小丽' });
  await until(() => bridge.state === 'active', '接通');
  assert.equal(live.connections, 1, '连喊两声只接通一次');
  assert.equal(box.recording, true);

  live.speak(tone(3000));
  await until(() => box.played.length > 3, '播放中');
  box.kws({ Keyword: '小丽' });
  await until(() => live.events.some((e) => e.type === 'session.instructions.append'), '打断');
  await until(() => box.count('start_play') === 2, '清空音箱缓冲');
});

test('WAKE_WORDS 留空时关闭自定义唤醒词', async () => {
  const { live, box } = await setup({ env: { WAKE_WORDS: '' } });
  box.kws({ Keyword: '小丽' });
  await sleep(100);
  assert.equal(live.connections, 0);
});

const lesson = async ({ live, bridge, box }, text) => {
  box.kws({ Keyword: '英语老师' });
  await until(() => bridge.state === 'active', '上课');
  live.send({ type: 'session.output_transcript.delta', delta: '跟我说 I need help' });
  live.hear(text);
  await sleep(50);
  bridge.end('下课'); // 最后一句还没到停顿时间，也不能丢
  await until(() => bridge.state === 'idle', '下课');
};

test('英语课：专用提示词、课后更新进度、下次带上，家长备注不变', async () => {
  const s = await setup();
  const { live, bridge, config } = s;
  const file = config.english.memoryFile;
  live.summary = () => ({ text: '# 英语学习进度\n## 还不熟\nhelp\n## 下次计划\n复习 help\n## 家长备注\n模型乱写的' });
  await lesson(s, 'I need help');
  await until(() => !bridge.saving, '整理');

  const first = live.events.find((e) => e.type === 'session.start').session;
  assert.match(first.instructions, /小学低年级/);
  assert.match(first.instructions, /这是第一节课/);
  assert.equal(first.speech_eagerness, 'low');
  assert.equal(first.delegation.responses.tools, undefined);
  const [req] = live.summaries;
  assert.equal(req.path, '/v1/responses');
  assert.equal(req.auth, 'Bearer test-key');
  assert.equal(req.model, 'gpt-6-luna');
  assert.match(req.input, /孩子：I need help/);
  assert.match(req.input, /老师：跟我说 I need help/);
  assert.match(readFileSync(file, 'utf8'), /复习 help/);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /模型乱写的/);
  assert.equal(existsSync(`${file}.pending`), false);

  writeFileSync(file, `${readFileSync(file, 'utf8')}这周教动物\n`);
  await lesson(s, 'cat');
  await until(() => !bridge.saving, '再次整理');
  const second = live.events.filter((e) => e.type === 'session.start')[1].session;
  assert.match(second.instructions, /复习 help/);
  assert.match(second.instructions, /这周教动物/);
  assert.match(readFileSync(file, 'utf8'), /这周教动物/);
});

test('英语课：整理失败不丢记录、不覆盖旧进度，下次补上', async () => {
  const s = await setup();
  const { live, bridge, config, logs } = s;
  const file = config.english.memoryFile;
  live.summary = () => ({ code: 429 });
  await lesson(s, 'first lesson');
  await until(() => !bridge.saving, '失败');
  assert.ok(logs.some((l) => l.includes('记录已留着')));
  assert.equal(existsSync(file), false);

  live.summary = () => ({ text: '不完整', status: 'incomplete' });
  await lesson(s, 'second lesson');
  await until(() => !bridge.saving, '不完整');
  assert.equal(existsSync(file), false);
  const start = live.events.filter((e) => e.type === 'session.start')[1].session;
  assert.match(start.instructions, /first lesson/, '没整理的内容老师也能看到');

  live.summary = () => ({ text: '# 进度\n## 下次计划\n好' });
  await lesson(s, 'third lesson');
  await until(() => !bridge.saving, '成功');
  assert.match(live.summaries.at(-1).input, /first lesson[\s\S]*second lesson[\s\S]*third lesson/);
  assert.ok(existsSync(file));
});

test('普通聊天和没开口的英语课都不整理进度', async () => {
  const s = await setup();
  await s.connect();
  s.live.hear('你好');
  await sleep(50);
  s.bridge.end('结束');
  await until(() => s.bridge.state === 'idle', '结束');
  s.box.asr('学英语');
  await until(() => s.bridge.state === 'active', '上课');
  s.bridge.end('结束');
  await until(() => s.bridge.state === 'idle', '结束');
  await sleep(100);
  assert.equal(s.live.summaries.length, 0);
});

test('英语课快结束时提醒老师收尾，说“下课”挂断', async () => {
  const { live, bridge, box, config } = await setup();
  Object.assign(config.english, { maxMs: 5000, wrapUpMs: 4800 });
  box.asr('学英语');
  await until(() => live.events.some((e) => e.content?.includes('还剩一分钟')), '收尾提醒');
  live.hear('下课');
  await until(() => bridge.state === 'idle', '下课');
});

test('整句才算再见', async () => {
  const { live, bridge, connect } = await setup();
  await connect();
  live.hear('再见');
  await sleep(300);
  live.hear('用英语怎么说');
  await sleep(1300);
  assert.equal(bridge.state, 'active');
});

for (const text of ['拜拜', '拜拜,再见', '小爱同学 。拜拜', '好啦，再见小美']) {
  test(`“${text}”会挂断`, async () => {
    const { live, bridge, connect } = await setup();
    await connect();
    live.hear(text);
    await until(() => bridge.state === 'idle', '挂断');
  });
}

test('句子里提到再见、只喊名字，都不会挂断', async () => {
  const { live, bridge, connect } = await setup();
  await connect();
  for (const text of ['再见到他的时候', '拜拜用日语怎么说', '小美小美', '好的谢谢']) {
    live.hear(text);
    await sleep(1200);
    assert.equal(bridge.state, 'active', text);
  }
});

test('音箱断线时挂断 GPT-Live，不会继续计费', async () => {
  const { live, bridge, box, connect } = await setup();
  await connect();
  box.ws.terminate();
  await until(() => bridge.state === 'idle' && live.disconnected, '断开');
  assert.ok(live.events.some((e) => e.type === 'session.close'));
});

test('接通失败会语音提示，并可再次尝试', async () => {
  const { live, bridge, box, logs } = await setup({ live: { reject: true } });
  box.asr('打开聊天');
  await until(() => box.calls.some((c) => c.payload?.includes?.('tts_play.sh')), '语音提示');
  assert.ok(logs.some((l) => l.includes('invalid_model')));
  assert.equal(bridge.state, 'idle');
  assert.equal(box.recording, false);
  box.asr('打开聊天');
  await until(() => live.connections === 2, '重试');
});

test('接通途中断线能回到空闲', async () => {
  const { live, bridge, box } = await setup({ live: { stall: true } });
  box.asr('打开聊天');
  await until(() => live.events.length, '开始接通');
  assert.equal(bridge.state, 'starting');
  box.ws.terminate();
  await until(() => bridge.state === 'idle', '回到空闲');
  await sleep(100);
  assert.equal(bridge.state, 'idle');
  assert.ok(live.disconnected, '不应留下连接');
});

test('拒绝浏览器和 IP 不符的连接', async () => {
  const { speaker } = await setup();
  const refused = (opts) => new Promise((r) => {
    const ws = new WebSocket(`ws://127.0.0.1:${speaker.port}`, opts);
    ws.on('open', () => { ws.terminate(); r(false); });
    ws.on('error', () => r(true));
  });
  assert.equal(await refused({ origin: 'http://evil.example' }), true);
  speaker.speakerIp = '192.168.1.99';
  assert.equal(await refused({}), true);
});

test('播放器按实时速度送，不会灌爆音箱', async () => {
  let sent = 0;
  const p = new PacedPlayer((c) => (sent += c.length));
  p.push(tone(2000));
  assert.ok(sent <= 960 * 32, `一开始送了 ${sent / 32}ms`);
  await sleep(500);
  assert.ok(sent >= 1200 * 32 && sent <= 1600 * 32, `500ms 后送了 ${sent / 32}ms`);
  p.clear();
});

test('播放器先攒缓冲，网络抖动时不断声', async () => {
  let sent = 0;
  const p = new PacedPlayer((c) => (sent += c.length), { prebufferMs: 350 });
  p.push(tone(100));
  assert.equal(sent, 0, '没攒够就开播了');
  for (const wait of [100, 100, 100, 300, 0, 0, 250, 50, 50]) {
    await sleep(wait); // 每 100ms 的声音，到得忽快忽慢
    p.push(tone(100));
  }
  assert.equal(p.gaps, 0);
  assert.ok(sent > 0);
  await sleep(700);
  p.push(tone(50)); // 很短的一句，攒不满也要播出来
  const before = sent;
  await sleep(450);
  assert.equal(sent - before, 50 * 32);
  p.clear();
});

test('静音时补厚变薄的缓冲，太厚时跳过', () => {
  const p = new PacedPlayer(() => {}, { prebufferMs: 700 });
  p.push(tone(700));
  const quiet = Buffer.alloc(100 * 32);
  p.playedUntil -= 400; // 网络停顿吃掉了 400ms
  p.pushQuiet(quiet);
  assert.ok(p.remainingMs > 480, `补完 ${p.remainingMs}ms`);
  p.push(tone(800));
  const before = p.remainingMs;
  p.pushQuiet(quiet);
  assert.ok(p.remainingMs <= before);
  p.clear();
});

test('兼容 OwnDing fork 的二进制音频帧，坏帧不会让程序崩溃', async () => {
  const { live, box, connect } = await setup();
  await connect();
  const voice = tone(60);
  box.ws.send(Buffer.from('OXS1\xff\xff\xff\x7f', 'latin1'));
  box.micV2(voice);
  await until(() => live.audio.length, '麦克风音频');
  assert.deepEqual(live.audio[0], voice);
});

test('电脑麦克风模式：开始、双向音频、结束，且拒绝其他网站', async () => {
  const live = await fakeLive();
  const config = loadConfig({ OPENAI_API_KEY: 'k', LIVE_URL: live.url, FULL_DUPLEX: '1' });
  config.port = 44017;
  const mic = new BrowserMic(config);
  const bridge = new Bridge(mic, config, { log() {} });
  await mic.listen();
  cleanups.push(() => mic.stop());
  assert.match(await (await fetch('http://localhost:44017/')).text(), /麦克风测试/);
  const bad = new WebSocket('ws://127.0.0.1:44017', { origin: 'http://evil.example' });
  assert.equal(await new Promise((r) => { bad.on('open', () => r('open')); bad.on('error', () => r('refused')); }), 'refused');

  const ws = new WebSocket('ws://127.0.0.1:44017', { origin: 'http://localhost:44017' });
  const got = [];
  ws.on('message', (d, bin) => bin && got.push(d));
  await new Promise((r) => ws.once('open', r));
  config.english.memoryFile = join(tmpdir(), 'xiaoai-unused', 'english.md');
  ws.send('start:english');
  await until(() => bridge.state === 'active', '英语课');
  assert.match(live.events[0].session.instructions, /小学低年级/);
  ws.send('stop');
  await until(() => bridge.state === 'idle', '下课');
  ws.send('start');
  await until(() => bridge.state === 'active', '接通');
  live.speak(tone(120));
  await until(() => got.length, '播放');
  ws.send(tone(60));
  await until(() => live.audio.length, '收音');
  assert.equal(loud(live.audio[0]), true, '全双工时 AI 说话也收音');
  ws.send('stop');
  await until(() => bridge.state === 'idle', '结束');
});
