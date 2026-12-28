import { LiveSession } from './live.js';
import { PacedPlayer, isLoud } from './audio.js';
import { Memory } from './memory.js';

const PRICE_PER_MINUTE = 0.05; // GPT-Live-1.2 语音单价（美元），不含后台模型
const TAIL_MS = 500; // AI 说完后再等一会儿才开麦，避开余音
const DROP_QUIET_MS = 600; // 打断后，等旧的回答安静这么久再恢复播放
const DROP_MAX_MS = 5000;
const UTTERANCE_GAP_MS = 1000;

const normalize = (s) => s.replace(/[\s\p{P}]/gu, '');
const matches = (text, phrases) => phrases.some((p) => normalize(p) === normalize(text));
// 道别时常带的词；整句只有这些词加结束口令，才算要挂断
const FAREWELL_EXTRAS = '小爱同学,小美同学,小美,老师,谢谢你,谢谢,下次再聊,明天见,晚安,那就,那,我们,先,好的,好,嗯,啦,了,吧,哦,喔,呀,啊'.split(',');
const isFarewell = (text, phrases) => {
  let rest = normalize(text);
  if (!rest || rest.length > 30) return false;
  let found = false;
  const words = [...phrases.map((p) => [normalize(p), true]), ...FAREWELL_EXTRAS.map((w) => [w, false])]
    .filter(([w]) => w)
    .sort((a, b) => b[0].length - a[0].length);
  while (rest) {
    const hit = words.find(([w]) => rest.startsWith(w));
    if (!hit) return false;
    found ||= hit[1];
    rest = rest.slice(hit[0].length);
  }
  return found;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 把一台“音箱”和 GPT-Live 会话接起来：idle → starting → active → ending → idle */
export class Bridge {
  constructor(speaker, config, { log = console.log, createSession = (c) => new LiveSession(c) } = {}) {
    Object.assign(this, { speaker, config, log, createSession });
    this.state = 'idle';
    this.mode = config;
    this.memory = new Memory(config.english.memoryFile, config);
    this.saving = null; // 课后正在整理进度
    this.player = new PacedPlayer((chunk) => speaker.play(chunk));

    speaker.on('connected', (who) => log(`✅ 已连接：${who}`));
    speaker.on('disconnected', () => {
      log('❌ 音箱已断开');
      this.end('音箱断开');
    });
    speaker.on('start', (mode) => this.begin(mode));
    speaker.on('stop', () => this.end('手动结束'));
    speaker.on('wake', () => this.interrupt());
    speaker.on('keyword', (word) => this.#onKeyword(word));
    speaker.on('command', (text) => this.#onCommand(text));
    speaker.on('audio', (pcm) => this.#onMic(pcm));
  }

  /** 自定义唤醒词：空闲时直接接通，对话中用来打断 */
  #onKeyword(word) {
    const english = matches(word, this.config.english.wakeWords);
    if (!english && !matches(word, this.config.wakeWords)) return;
    if (this.state === 'idle') this.begin(english ? 'english' : undefined);
    else this.interrupt();
  }

  #onCommand(text) {
    if (this.state === 'idle') {
      if (matches(text, this.config.english.startPhrases)) this.begin('english');
      else if (matches(text, this.config.startPhrases)) this.begin();
      return;
    }
    // 对话中喊了“小爱同学”：小爱也听到了这句话，别让它一起回答
    this.speaker.silenceXiaoAi().catch((e) => this.log(`⚠️ ${e.message}`));
    if (isFarewell(text, this.mode.stopPhrases)) {
      this.end('用户结束');
    }
  }

  async begin(name) {
    if (this.state !== 'idle') return;
    this.state = 'starting';
    this.mode = name === 'english' ? { ...this.config, ...this.config.english, memory: this.memory } : this.config;
    this.log(`📞 正在接通 GPT-Live${this.mode.name ? `（${this.mode.name}）` : ''}…`);
    const live = this.createSession(this.mode);
    this.transcript = [];
    this.live = live;
    this.dropping = false;
    this.lastSound = 0;
    this.userText = '';
    this.aiText = '';
    this.player.clear();
    this.player.gaps = 0;

    live.on('audio', (pcm) => this.#onAiAudio(pcm));
    live.on('userText', (t) => this.#onUserText(t));
    live.on('aiText', (t) => {
      this.#touch();
      this.aiText += t;
      clearTimeout(this.aiTimer);
      this.aiTimer = setTimeout(() => this.#flushAiText(), UTTERANCE_GAP_MS);
    });
    live.on('activity', () => this.#touch());
    live.on('error', (e) => this.log(`⚠️ GPT-Live：${e.message}`));
    live.on('closed', (info) => this.#onClosed(live, info));

    try {
      // 两件事同时做，缩短等待
      const results = await Promise.allSettled([live.start(), this.speaker.silenceXiaoAi()]);
      if (results[0].status === 'rejected') throw results[0].reason;
      if (results[1].status === 'rejected') this.log(`⚠️ ${results[1].reason.message}`);
      if (this.state !== 'starting') return; // 接通途中被取消，end() 已处理
      await this.speaker.open();
      if (this.state !== 'starting') await this.speaker.close();
    } catch (e) {
      this.log(`❌ 接通失败：${e.message}`);
      const cancelled = this.state !== 'starting';
      if (live.started) return this.end('接通失败');
      this.state = 'idle';
      if (!cancelled) {
        await sleep(this.config.sayDelayMs ?? 2000); // 等小爱的语音服务重启完
        await this.speaker.say('连接失败，请看电脑上的日志').catch(() => {});
      }
      return;
    }
    if (this.state !== 'starting') return;
    this.state = 'active';
    this.log('🟢 已接通');
    this.#touch();
    this.maxTimer = setTimeout(() => this.end('达到单次时长上限'), this.mode.maxMs);
    if (this.mode.wrapUpMs < this.mode.maxMs) {
      this.wrapUpTimer = setTimeout(
        () => live.instruct('还剩一分钟下课。教完手上这一句就收尾：让孩子说一遍今天学会的，具体地夸他，再说再见。不要教新内容。'),
        this.mode.maxMs - this.mode.wrapUpMs,
      );
    }
    this.idleTimer = setInterval(() => {
      if (!this.#speaking() && Date.now() - this.lastActivity > this.mode.idleMs) this.end('长时间没人说话');
    }, 500);
  }

  #touch() {
    this.lastActivity = Date.now();
  }

  /** AI 的声音是否还在（或刚刚还在）喇叭里 */
  #speaking() {
    return Date.now() < this.lastSound + TAIL_MS;
  }

  #onMic(pcm) {
    if (this.state !== 'active') return;
    // 送等长的静音而不是不送：GPT-Live 需要连续的音频流来计时
    const muted = !this.config.fullDuplex && this.#speaking();
    this.live.sendAudio(muted ? Buffer.alloc(pcm.length) : pcm);
  }

  #onAiAudio(pcm) {
    if (this.state !== 'active' && this.state !== 'starting') return;
    const loud = isLoud(pcm);
    if (this.dropping) {
      const now = Date.now();
      if (now - this.lastDropped < DROP_QUIET_MS && now < this.dropUntil) {
        if (loud) this.lastDropped = now;
        return;
      }
      this.dropping = false;
    }
    if (loud) this.player.push(pcm);
    else this.player.pushQuiet(pcm);
    if (loud) {
      this.lastSound = Date.now() + this.player.remainingMs;
      this.#touch();
    }
  }

  #onUserText(delta) {
    this.#touch();
    this.userText += delta;
    clearTimeout(this.userTimer);
    // 停顿一下再判断，免得“再见到他时”被当成“再见”
    this.userTimer = setTimeout(() => {
      const text = this.#flushUserText();
      if (isFarewell(text, this.mode.stopPhrases)) this.end('用户结束');
    }, UTTERANCE_GAP_MS);
  }

  #flushUserText() {
    const text = this.userText.trim();
    this.userText = '';
    if (text) {
      this.log(`🧑 ${text}`);
      this.transcript.push(`孩子：${text}`);
    }
    return text;
  }

  #flushAiText() {
    const text = this.aiText.trim();
    this.aiText = '';
    if (!text) return;
    this.log(`🤖 ${text}`);
    this.transcript.push(`老师：${text}`);
  }

  #saveProgress() {
    if (!this.mode.memory || !this.transcript.some((l) => l.startsWith('孩子：'))) return;
    this.log('📝 正在整理学习进度…');
    const saving = this.mode.memory
      .save(this.transcript.join('\n'))
      .then(() => this.log(`✅ 学习进度已更新：${this.mode.memoryFile}`))
      .catch((e) => this.log(`⚠️ 学习进度没整理成功，记录已留着，下次课后再补：${e.message}`))
      .finally(() => {
        if (this.saving === saving) this.saving = null;
      });
    this.saving = saving;
  }

  interrupt() {
    if (this.state !== 'active') return;
    this.#touch();
    if (!this.#speaking()) return;
    this.log('✋ 打断');
    this.player.clear();
    this.lastSound = 0;
    this.dropping = true;
    this.lastDropped = Date.now();
    this.dropUntil = Date.now() + DROP_MAX_MS;
    this.speaker.flush().catch((e) => this.log(`⚠️ ${e.message}`));
    this.live.interrupt();
  }

  end(reason) {
    if (this.state !== 'active' && this.state !== 'starting') return;
    const { live } = this;
    this.log(`📴 结束：${reason}`);
    this.state = 'ending';
    clearTimeout(this.wrapUpTimer);
    clearTimeout(this.maxTimer);
    clearInterval(this.idleTimer);
    clearTimeout(this.userTimer);
    this.player.clear();
    if (live.started) live.close();
    else live.abort();
  }

  async #onClosed(live, { seconds, reason }) {
    if (this.live !== live) return;
    clearTimeout(this.wrapUpTimer);
    clearTimeout(this.maxTimer);
    clearInterval(this.idleTimer);
    clearTimeout(this.userTimer);
    clearTimeout(this.aiTimer);
    this.#flushUserText();
    this.#flushAiText();
    this.player.clear();
    this.state = 'ending';
    this.log(`⏹️ 会话结束（${reason}），通话 ${seconds} 秒，语音约 $${((seconds / 60) * PRICE_PER_MINUTE).toFixed(3)}${this.player.gaps ? `，声音断供 ${this.player.gaps} 次` : ''}`);
    this.#saveProgress();
    await this.speaker.close();
    this.live = null;
    this.state = 'idle';
  }
}
