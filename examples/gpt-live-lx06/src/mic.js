import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { WebSocketServer, WebSocket } from 'ws';

/** 用浏览器的麦克风和扬声器冒充音箱，刷机前先验证 GPT-Live。接口与 XiaoAiSpeaker 一致。 */
export class BrowserMic extends EventEmitter {
  constructor({ port }) {
    super();
    this.port = port;
    this.ws = null;
  }

  async listen() {
    const page = await readFile(new URL('../public/mic.html', import.meta.url));
    this.http = createServer((req, res) => {
      if (req.url !== '/') return res.writeHead(404).end();
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page);
    });
    const wss = new WebSocketServer({
      server: this.http,
      // 只接受自己的页面，防止别的网站连进来花你的额度
      verifyClient: ({ origin }) => [`http://localhost:${this.port}`, `http://127.0.0.1:${this.port}`].includes(origin),
    });
    wss.on('connection', (ws) => {
      this.ws?.close();
      this.ws = ws;
      ws.on('message', (data, isBinary) => {
        if (this.ws !== ws) return;
        if (isBinary) this.emit('audio', data);
        else if (data.toString() === 'start') this.emit('start');
        else if (data.toString() === 'start:english') this.emit('start', 'english');
        else if (data.toString() === 'stop') this.emit('stop');
        else if (data.toString() === 'interrupt') this.emit('wake');
      });
      ws.on('close', () => {
        if (this.ws !== ws) return;
        this.ws = null;
        this.emit('disconnected');
      });
      this.emit('connected', '浏览器');
    });
    await new Promise((resolve, reject) => {
      this.http.once('error', reject);
      this.http.listen(this.port, '127.0.0.1', resolve);
    });
  }

  #text(type, text) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type, text }));
  }

  async silenceXiaoAi() {}
  async open() {
    this.#text('state', 'open');
  }
  async close() {
    this.#text('state', 'closed');
  }
  play(pcm) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(pcm);
  }
  async flush() {
    this.#text('flush');
  }
  async say(text) {
    this.#text('notice', text);
  }
  stop() {
    this.ws?.terminate();
    this.http?.close();
  }
}
