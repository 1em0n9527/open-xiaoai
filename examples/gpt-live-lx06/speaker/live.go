package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"
)

type obj = map[string]any

// Event 是 GPT-Live 发来的事件里用得到的字段
type Event struct {
	Type   string `json:"type"`
	Delta  string `json:"delta"`
	Reason string `json:"reason"`
	Usage  struct {
		Seconds float64 `json:"seconds"`
	} `json:"usage"`
	Error struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

func (e *Event) err() error { return fmt.Errorf("%s %s", e.Error.Code, e.Error.Message) }

// Live 是一次 GPT-Live 会话的连接
type Live struct {
	ws   *WS
	out  chan []byte
	quit chan struct{}
	once sync.Once
	diag *Diag
	lost int // 网络堵住时丢掉的麦克风声音
}

// dialLive 连接并等待 session.started
func dialLive(ctx context.Context, c *Config, m Mode, instructions string, d *Diag) (*Live, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	began := time.Now()
	ws, err := dialWS(ctx, c.URL, c.Key)
	if err != nil {
		return nil, err
	}
	opened := time.Since(began)
	// 等待期间被取消或超时就断开，读取会立刻返回
	unhook := context.AfterFunc(ctx, func() { ws.Close() })
	backend := obj{"model": c.Backend}
	if m.WebSearch {
		backend["tools"], backend["tool_choice"] = []obj{{"type": "web_search"}}, "auto"
	}
	hello, _ := json.Marshal(obj{"type": "session.start", "event_id": "start", "session": obj{
		"model": c.Model, "instructions": instructions, "speech_eagerness": m.Eagerness,
		"audio": obj{"format": obj{"type": "audio/pcm", "rate": rate}, "output": obj{"voice": c.Voice}},
		// 开场白同时也是“已经接通”的提示音
		"input":      []obj{{"type": "message", "role": "developer", "content": []obj{{"type": "input_text", "text": m.Greeting}}}},
		"delegation": obj{"type": "responses", "responses": backend},
	}})
	err = ws.Write(hello)
	for err == nil {
		var e Event
		var raw []byte
		if raw, err = ws.Read(); err != nil {
			break
		}
		json.Unmarshal(raw, &e)
		if e.Type == "error" {
			err = e.err()
		} else if e.Type == "session.started" {
			if !unhook() { // 刚好在这一刻被取消，连接已经关了
				return nil, ctx.Err()
			}
			l := &Live{ws: ws, out: make(chan []byte, 200), quit: make(chan struct{}), diag: d}
			go l.writer()
			logf("⏱️ 连上 %d ms，会话就绪 %d ms", opened.Milliseconds(), time.Since(began).Milliseconds())
			return l, nil
		}
	}
	unhook()
	ws.Close()
	if ctx.Err() == context.DeadlineExceeded {
		err = errors.New("连接 GPT-Live 超时")
	}
	return nil, err
}

func (l *Live) writer() {
	for {
		select {
		case b := <-l.out:
			began := time.Now()
			err := l.ws.Write(b)
			l.diag.Took("发送", time.Since(began))
			if err != nil {
				l.ws.Close() // 读取那边会发现并收尾
				return
			}
		case <-l.quit:
			return
		}
	}
}

// Read 不断读事件，直到断开
func (l *Live) Read(on func(*Event)) {
	for {
		raw, err := l.ws.Read()
		if err != nil {
			return
		}
		l.diag.Tick("接收")
		e := &Event{}
		if json.Unmarshal(raw, e) == nil {
			on(e)
		}
	}
}

func (l *Live) send(v obj) {
	b, _ := json.Marshal(v)
	select {
	case l.out <- b:
	default: // 网络堵了 10 秒以上，丢掉
	}
}

// SendAudio 积压超过约 1 秒就丢掉新的：补发旧声音没有意义，还会因为超速被 GPT-Live 拒收
func (l *Live) SendAudio(pcm []byte) {
	if len(l.out) > 16 {
		l.lost++
		return
	}
	l.send(obj{"type": "session.input_audio.append", "audio": base64.StdEncoding.EncodeToString(pcm)})
}

func (l *Live) Instruct(s string) {
	l.send(obj{"type": "session.instructions.append", "delegation_id": nil, "content": s})
}

func (l *Live) Close() { l.once.Do(func() { close(l.quit); l.ws.Close() }) }
