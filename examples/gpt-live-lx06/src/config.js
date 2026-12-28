import { fileURLToPath } from 'node:url';

const path = (name) => fileURLToPath(new URL(`../${name}`, import.meta.url));
const list = (s) => s.split(/[,，]/).map((x) => x.trim()).filter(Boolean);

function number(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} 必须是大于 0 的数字，现在是：${raw}`);
  return n;
}

export function loadConfig(env = process.env) {
  if (!env.OPENAI_API_KEY) throw new Error('没有 OPENAI_API_KEY。请把 .env.example 复制成 .env 并填写。');
  return {
    apiKey: env.OPENAI_API_KEY,
    liveUrl: env.LIVE_URL || 'wss://api.openai.com/v1/live/sessions',
    model: env.LIVE_MODEL || 'gpt-live-1.2',
    voice: env.VOICE || 'bailin',
    backendModel: env.BACKEND_MODEL || 'gpt-6-luna',
    speechEagerness: env.SPEECH_EAGERNESS || 'medium',
    wakeWords: list(env.WAKE_WORDS ?? '小丽'),
    startPhrases: list(env.START_PHRASES || '打开聊天,开始聊天,打开实时对话'),
    stopPhrases: list(env.STOP_PHRASES || '再见,拜拜,退出聊天,结束聊天,关闭聊天'),
    idleMs: number(env, 'IDLE_SECONDS', 30) * 1000,
    maxMs: number(env, 'MAX_SECONDS', 900) * 1000,
    port: number(env, 'PORT', 4399),
    speakerIp: (env.SPEAKER_IP || '').trim(),
    fullDuplex: env.FULL_DUPLEX === '1',
    promptFile: path('prompt.txt'),
    greeting: '现在立刻用你的语气说“来啦，想聊什么呀？”，然后停下来听用户说话。',
    webSearch: true,
    // 英语课：覆盖上面的同名设置
    english: {
      name: '英语课',
      promptFile: path('prompt-english.txt'),
      greeting: '现在开始上课。用中文亲切地打招呼；有学习进度就提一句上次学了什么，没有就简单介绍今天要玩英语小游戏。只说一两句，再问一个很容易回答的问题，然后停下来等孩子。',
      webSearch: false,
      speechEagerness: 'low', // 孩子想得慢，别抢话
      wakeWords: list(env.ENGLISH_WAKE_WORDS ?? '英语老师'),
      startPhrases: list(env.ENGLISH_START_PHRASES || '学英语,开始学英语,上英语课'),
      stopPhrases: [...list(env.STOP_PHRASES || '再见,拜拜,退出聊天,结束聊天,关闭聊天'), '下课', '下课了', '不学了', '我不想学了'],
      idleMs: number(env, 'ENGLISH_IDLE_SECONDS', 60) * 1000,
      maxMs: number(env, 'ENGLISH_MAX_SECONDS', 600) * 1000,
      wrapUpMs: 60000,
      memoryFile: path('memory/english.md'),
    },
  };
}
