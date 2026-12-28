// 全程使用 16 kHz、单声道、16 位小端 PCM：音箱和 GPT-Live 都直接支持，不用重采样。
export const RATE = 16000;
export const BYTES_PER_MS = (RATE * 2) / 1000;

export function rms(pcm) {
  const n = pcm.length >> 1;
  if (!n) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = pcm.readInt16LE(i * 2);
    sum += v * v;
  }
  return Math.sqrt(sum / n);
}

// 低于这个响度当作静音。GPT-Live 没有“这句说完了”的事件，只能靠声音判断。
export const isLoud = (pcm) => rms(pcm) > 80;

/**
 * 按实时速度往外送音频。音箱客户端写 aplay 超过 100ms 会直接丢数据，
 * 所以不能一次灌进去，只允许比播放进度提前 leadMs。
 * 开播前先攒 prebufferMs（实测中转站的声音偶尔会停 580ms），不然网络一抖声音就断；断供后也要重新攒。
 */
export class PacedPlayer {
  constructor(send, { leadMs = 900, chunkMs = 60, prebufferMs = 700 } = {}) {
    this.send = send;
    this.leadMs = leadMs;
    this.prebufferMs = prebufferMs;
    this.holdUntil = 0; // 正在攒缓冲时，最晚什么时候开播
    this.gaps = 0; // 播到一半断供的次数
    this.chunkBytes = chunkMs * BYTES_PER_MS;
    this.queue = Buffer.alloc(0);
    this.playedUntil = 0; // 已送出的音频预计播完的时刻
    this.timer = null;
  }

  /** 静音时顺便调整缓冲：太厚就跳过，免得越聊回话越慢；变薄了就多垫一份 */
  pushQuiet(pcm) {
    const ms = this.remainingMs;
    if (ms > this.prebufferMs + 300) return;
    this.push(ms > 0 && ms < this.prebufferMs - 100 ? Buffer.concat([pcm, pcm]) : pcm);
  }

  push(pcm) {
    this.queue = Buffer.concat([this.queue, pcm]);
    this.#pump();
  }

  #pump() {
    clearTimeout(this.timer);
    this.timer = null;
    while (this.queue.length) {
      const now = Date.now();
      const ahead = this.playedUntil - now;
      if (ahead <= 0 && this.prebufferMs) {
        if (!this.holdUntil) {
          this.holdUntil = now + this.prebufferMs;
          if (this.playedUntil && -ahead < 1000) this.gaps++; // 隔很久才来的是新一句，不算断供
        }
        if (this.queue.length < this.prebufferMs * BYTES_PER_MS && now < this.holdUntil) {
          this.timer = setTimeout(() => this.#pump(), this.holdUntil - now);
          return;
        }
      }
      this.holdUntil = 0;
      if (ahead >= this.leadMs) {
        this.timer = setTimeout(() => this.#pump(), ahead - this.leadMs + 5);
        return;
      }
      const chunk = this.queue.subarray(0, this.chunkBytes);
      this.queue = this.queue.subarray(chunk.length);
      this.playedUntil = Math.max(this.playedUntil, now) + chunk.length / BYTES_PER_MS;
      this.send(chunk);
    }
  }

  get remainingMs() {
    const now = Date.now();
    return Math.max(0, this.playedUntil - now, this.holdUntil - now) + this.queue.length / BYTES_PER_MS;
  }

  clear() {
    clearTimeout(this.timer);
    this.timer = null;
    this.queue = Buffer.alloc(0);
    this.playedUntil = 0;
    this.holdUntil = 0;
  }
}
