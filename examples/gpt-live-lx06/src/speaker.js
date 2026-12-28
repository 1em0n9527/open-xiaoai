import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { RATE } from './audio.js';

// 与 open-xiaoai 官方 Gemini 示例相同的缓冲设置
const AUDIO = { pcm: 'noop', channels: 1, bits_per_sample: 16, sample_rate: RATE, period_size: 360, buffer_size: 1440 };

/**
 * 解析音频帧，兼容两种客户端：
 * - 原版 idootop：整个 JSON，bytes 是数字数组
 * - OwnDing fork：'OXS1' + 头长度(u32 LE) + JSON 头 + 原始字节
 */
export function decodeStream(frame) {
  if (frame.length < 8 || frame.toString('latin1', 0, 4) !== 'OXS1') {
    const { tag, bytes } = JSON.parse(frame.toString());
    return { tag, bytes: Buffer.from(bytes) };
  }
  const end = 8 + frame.readUInt32LE(4);
  if (end > frame.length) throw new Error('音频帧不完整');
  return { tag: JSON.parse(frame.toString('utf8', 8, end)).tag, bytes: frame.subarray(end) };
}

/**
 * open-xiaoai 客户端协议的服务端。
 * 事件：connected、disconnected、wake（喊了“小爱同学”）、keyword(text)（自定义唤醒词）、command(text)、audio(Buffer)
 */
export class XiaoAiSpeaker extends EventEmitter {
  constructor({ port, speakerIp }) {
    super();
    this.port = port;
    this.speakerIp = speakerIp;
    this.pending = new Map();
    this.ws = null;
  }

  listen() {
    return new Promise((resolve, reject) => {
      this.server = new WebSocketServer({
        port: this.port,
        // 客户端没有鉴权，所以拦掉浏览器（都带 Origin）和 IP 不符的设备
        verifyClient: ({ req }) => {
          const ip = req.socket.remoteAddress.replace(/^::ffff:/, '');
          const ok = !req.headers.origin && (!this.speakerIp || ip === this.speakerIp);
          if (!ok) console.warn(`已拒绝来自 ${ip} 的连接`);
          return ok;
        },
      });
      this.server.once('listening', () => {
        this.port = this.server.address().port;
        resolve();
      });
      this.server.once('error', reject);
      this.server.on('connection', (ws, req) => this.#onConnection(ws, req));
    });
  }

  #onConnection(ws, req) {
    if (this.ws) {
      // 音箱断电重启时旧连接可能还没超时，以新连接为准
      const old = this.ws;
      this.#drop(old);
      old.terminate();
    }
    this.ws = ws;
    ws.alive = true;
    ws.on('pong', () => (ws.alive = true));
    const heartbeat = setInterval(() => {
      if (!ws.alive) return ws.terminate();
      ws.alive = false;
      ws.ping();
    }, 10000);
    ws.on('message', (data, isBinary) => {
      let msg;
      try {
        msg = isBinary ? decodeStream(data) : JSON.parse(data.toString());
      } catch {
        return;
      }
      if (isBinary) {
        if (msg.tag === 'record') this.emit('audio', msg.bytes);
      } else if (msg.Response) {
        this.pending.get(msg.Response.id)?.(msg.Response);
      } else if (msg.Event) {
        this.#onEvent(msg.Event);
      }
    });
    ws.on('error', () => {});
    ws.on('close', () => {
      clearInterval(heartbeat);
      this.#drop(ws);
    });
    this.emit('connected', req.socket.remoteAddress);
  }

  #drop(ws) {
    if (this.ws !== ws) return;
    this.ws = null;
    for (const done of this.pending.values()) done({ code: -1, msg: '音箱已断开' });
    this.emit('disconnected');
  }

  #onEvent({ event, data }) {
    // 音箱上的 open-xiaoai kws 组件；它启动时还会发一个字符串 "Started"
    if (event === 'kws' && typeof data?.Keyword === 'string') return void this.emit('keyword', data.Keyword);
    if (event !== 'instruction' || !data?.NewLine) return;
    let line;
    try {
      line = JSON.parse(data.NewLine);
    } catch {
      return;
    }
    if (line.header?.namespace !== 'SpeechRecognizer' || line.header?.name !== 'RecognizeResult') return;
    const { is_final, is_vad_begin, results } = line.payload ?? {};
    const text = results?.[0]?.text ?? '';
    if (!text && !is_vad_begin) this.emit('wake');
    else if (text && is_final) this.emit('command', text);
  }

  /** 调用音箱端命令，失败时抛错 */
  async call(command, payload = null, timeoutMs = 10000) {
    if (!this.ws) throw new Error('音箱未连接');
    const id = randomUUID();
    const res = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ code: -1, msg: '超时' }), timeoutMs);
      this.pending.set(id, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      this.ws.send(JSON.stringify({ Request: { id, command, payload } }));
    }).finally(() => this.pending.delete(id));
    if (res.code) throw new Error(`音箱执行 ${command} 失败：${res.msg}`);
    return res.data;
  }

  /** 让原来的小爱闭嘴。它会重启语音服务，约 1-2 秒 */
  silenceXiaoAi() {
    return this.call('run_shell', '/etc/init.d/mico_aivs_lab restart >/dev/null 2>&1');
  }

  async open() {
    await this.call('start_play', AUDIO);
    await this.call('start_recording', AUDIO);
  }

  async close() {
    if (!this.ws) return;
    await Promise.allSettled([this.call('stop_recording'), this.call('stop_play')]);
  }

  play(pcm) {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    // 两种客户端都认这个 JSON 格式
    this.ws.send(Buffer.from(JSON.stringify({ id: randomUUID(), tag: 'play', bytes: [...pcm] })));
  }

  /** 立即停声：重启 aplay，丢掉它缓冲里的音频 */
  async flush() {
    await this.call('start_play', AUDIO);
  }

  /** 用小爱自带的声音播报 */
  async say(text) {
    const quoted = `'${text.replaceAll("'", `'\\''`)}'`;
    await this.call('run_shell', `/usr/sbin/tts_play.sh ${quoted}`, 20000);
  }

  stop() {
    this.ws?.terminate();
    this.server?.close();
  }
}
