package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Mode 是一种对话：普通聊天或英语课
type Mode struct {
	Name, PromptFile, Greeting, Eagerness string
	WebSearch                             bool
	Wake, Start, Stop                     []string
	Idle, Max, WrapUp                     time.Duration
	Memory                                bool
}

type Config struct {
	Key, URL, Model, Voice, Backend string
	FullDuplex                      bool
	MemoryFile                      string
	Chat, English                   Mode
}

func list(s string) (out []string) {
	for _, x := range strings.FieldsFunc(s, func(r rune) bool { return r == ',' || r == '，' }) {
		if x = strings.TrimSpace(x); x != "" {
			out = append(out, x)
		}
	}
	return
}

func readText(file string) string {
	b, _ := os.ReadFile(file)
	return strings.TrimSpace(strings.TrimPrefix(string(b), "\uFEFF"))
}

// loadConfig 读 dir/config.env，格式和电脑版的 .env 一样
func loadConfig(dir string) (*Config, error) {
	env := map[string]string{}
	for _, line := range strings.Split(readText(filepath.Join(dir, "config.env")), "\n") {
		line = strings.TrimSpace(line)
		k, v, ok := strings.Cut(line, "=")
		if !ok || strings.HasPrefix(line, "#") {
			continue
		}
		env[strings.TrimSpace(k)] = strings.Trim(strings.TrimSpace(v), `"'`)
	}
	get := func(k, def string) string {
		if env[k] != "" {
			return env[k]
		}
		return def
	}
	// 写了但留空表示关闭
	words := func(k, def string) []string {
		if v, ok := env[k]; ok {
			return list(v)
		}
		return list(def)
	}
	var bad error
	secs := func(k string, def float64) time.Duration {
		n := def
		if v := env[k]; v != "" {
			var err error
			if n, err = strconv.ParseFloat(v, 64); err != nil || !(n > 0 && n < 1e6) {
				bad = fmt.Errorf("%s 必须是大于 0 的数字，现在是：%s", k, v)
			}
		}
		return time.Duration(n * float64(time.Second))
	}
	if env["OPENAI_API_KEY"] == "" {
		return nil, errors.New("config.env 里没有 OPENAI_API_KEY")
	}
	stop := list(get("STOP_PHRASES", "再见,拜拜,退出聊天,结束聊天,关闭聊天"))
	c := &Config{
		Key: env["OPENAI_API_KEY"], URL: get("LIVE_URL", "wss://api.openai.com/v1/live/sessions"),
		Model: get("LIVE_MODEL", "gpt-live-1.2"), Voice: get("VOICE", "bailin"), Backend: get("BACKEND_MODEL", "gpt-6-luna"),
		FullDuplex: env["FULL_DUPLEX"] == "1",
		MemoryFile: filepath.Join(dir, "memory", "english.md"),
		Chat: Mode{
			PromptFile: filepath.Join(dir, "prompt.txt"),
			Greeting:   "现在立刻用你的语气说“来啦，想聊什么呀？”，然后停下来听用户说话。",
			Eagerness:  get("SPEECH_EAGERNESS", "medium"), WebSearch: true,
			Wake: words("WAKE_WORDS", "小美"), Start: list(get("START_PHRASES", "打开聊天,开始聊天,打开实时对话")), Stop: stop,
			Idle: secs("IDLE_SECONDS", 30), Max: secs("MAX_SECONDS", 900),
		},
		English: Mode{
			Name: "英语课", PromptFile: filepath.Join(dir, "prompt-english.txt"),
			Greeting:  "现在开始上课。用中文亲切地打招呼；有学习进度就提一句上次学了什么，没有就简单介绍今天要玩英语小游戏。只说一两句，再问一个很容易回答的问题，然后停下来等孩子。",
			Eagerness: "low", // 孩子想得慢，别抢话
			Wake:      words("ENGLISH_WAKE_WORDS", "英语老师"), Start: list(get("ENGLISH_START_PHRASES", "学英语,开始学英语,上英语课")),
			Stop: append(append([]string{}, stop...), "下课", "下课了", "不学了", "我不想学了"),
			Idle: secs("ENGLISH_IDLE_SECONDS", 60), Max: secs("ENGLISH_MAX_SECONDS", 600), WrapUp: time.Minute, Memory: true,
		},
	}
	return c, bad
}
