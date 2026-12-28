import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import WebSocket from 'ws';
import { RATE } from './audio.js';

/** 每次接通时重新读，改完提示词不用重启 */
function readPrompt(file) {
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
  if (!text) throw new Error(`提示词文件是空的：${file}`);
  return text;
}

/** 一次 GPT-Live 会话。事件：audio(Buffer)、userText、aiText、activity、error(Error)、closed({seconds,reason}) */
export class LiveSession extends EventEmitter {
  constructor(config) {
    super();
    this.config = config;
    this.started = false;
    this.done = false;
    this.seconds = 0;
  }

  /** 连接并等待 session.started */
  start(timeoutMs = 15000) {
    const { config } = this;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail(new Error('连接 GPT-Live 超时')), timeoutMs);
      const fail = (this.abort = (err = new Error('已取消')) => {
        clearTimeout(timer);
        if (!this.started) {
          this.done = true;
          this.ws?.terminate();
        }
        reject(err);
      });
      this.instructions = readPrompt(config.promptFile);
      if (config.memory) {
        this.instructions += `\n\n【学习进度】\n${config.memory.read() || '还没有，这是第一节课。从求助保命句开始。'}`;
      }
      this.ws = new WebSocket(config.liveUrl, {
        headers: { Authorization: `Bearer ${config.apiKey}` },
      });
      this.ws.on('open', () => this.#send({ type: 'session.start', event_id: 'start', session: this.#session() }));
      this.ws.on('error', (err) => (this.started ? this.emit('error', err) : fail(err)));
      this.ws.on('close', (code) => {
        if (!this.started) fail(new Error(`GPT-Live 在启动前断开（${code}）`));
        else this.#finish('connection_lost');
      });
      this.ws.on('message', (raw) => {
        const event = JSON.parse(raw.toString());
        if (event.type === 'session.started') {
          this.started = true;
          clearTimeout(timer);
          resolve();
        } else if (event.type === 'error' && !this.started) {
          fail(new Error(`${event.error?.code ?? ''} ${event.error?.message ?? '未知错误'}`.trim()));
        } else {
          this.#onEvent(event);
        }
      });
    });
  }

  #session() {
    const { config } = this;
    return {
      model: config.model,
      instructions: this.instructions,
      speech_eagerness: config.speechEagerness,
      audio: { format: { type: 'audio/pcm', rate: RATE }, output: { voice: config.voice } },
      // 开场白同时也是“已经接通”的提示音
      input: [
        {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: config.greeting }],
        },
      ],
      delegation: {
        type: 'responses',
        responses: {
          model: config.backendModel,
          ...(config.webSearch && { tools: [{ type: 'web_search' }], tool_choice: 'auto' }),
        },
      },
    };
  }

  #onEvent(event) {
    switch (event.type) {
      case 'session.output_audio.delta':
        this.emit('audio', Buffer.from(event.delta, 'base64'));
        break;
      case 'session.input_transcript.delta':
        this.emit('userText', event.delta);
        break;
      case 'session.output_transcript.delta':
        this.emit('aiText', event.delta);
        break;
      case 'session.delegation.created':
      case 'response.event':
        this.emit('activity'); // 后台在查资料，不算闲置
        break;
      case 'session.usage.updated':
        this.seconds = event.usage?.seconds ?? this.seconds;
        break;
      case 'session.closed':
        this.seconds = event.usage?.seconds ?? this.seconds;
        this.#finish(event.reason);
        break;
      case 'error':
        this.emit('error', new Error(`${event.error?.code ?? ''} ${event.error?.message ?? ''}`.trim()));
        break;
    }
  }

  sendAudio(pcm) {
    if (this.started && !this.closing) {
      this.#send({ type: 'session.input_audio.append', audio: pcm.toString('base64') });
    }
  }

  /** 用户打断了 AI */
  interrupt() {
    this.instruct('用户打断了你。立刻停止刚才的话，不要接着说完，安静地听用户接下来说什么。');
  }

  /** 对话中途补一条指示 */
  instruct(content) {
    if (!this.started || this.closing) return;
    this.#send({ type: 'session.instructions.append', delegation_id: null, content });
  }

  close() {
    if (this.done || this.closing) return;
    this.closing = true;
    this.#send({ type: 'session.close' });
    // 收不到 session.closed 就强行断开，避免一直计费
    this.closeTimer = setTimeout(() => this.#finish('close_timeout'), 15000);
  }

  #finish(reason) {
    if (this.done) return;
    this.done = true;
    clearTimeout(this.closeTimer);
    this.ws.terminate();
    this.emit('closed', { seconds: this.seconds, reason });
  }

  #send(obj) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }
}
