package main

import (
	"context"
	"encoding/base64"
	"errors"
	"math"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	pricePerMinute = 0.05                   // GPT-Live-1.2 语音单价（美元），不含后台模型
	tail           = 500 * time.Millisecond // AI 说完后再等一会儿才开麦，避开余音
	dropQuiet      = 600 * time.Millisecond // 打断后，等旧的回答安静这么久再恢复播放
	dropMax        = 5 * time.Second
	chimeTail      = 250 * time.Millisecond // 叮咚响完后多久开始收音，比 tail 短，免得漏掉用户的头几个字
	utteranceGap   = time.Second
)

func normalize(s string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) || unicode.IsPunct(r) {
			return -1
		}
		return r
	}, s)
}

func matches(s string, phrases []string) bool {
	return slices.ContainsFunc(phrases, func(p string) bool { return normalize(p) == normalize(s) })
}

// 道别时常带的词；整句只有这些词加结束口令，才算要挂断
var farewellExtras = list("小爱同学,小美同学,小美,老师,谢谢你,谢谢,下次再聊,明天见,晚安,那就,那,我们,先,好的,好,嗯,啦,了,吧,哦,喔,呀,啊")

func isFarewell(s string, phrases []string) bool {
	rest := normalize(s)
	if rest == "" || utf8.RuneCountInString(rest) > 30 {
		return false
	}
	type word struct {
		s   string
		end bool
	}
	var words []word
	for _, p := range phrases {
		if p = normalize(p); p != "" {
			words = append(words, word{p, true})
		}
	}
	for _, p := range farewellExtras {
		words = append(words, word{p, false})
	}
	sort.SliceStable(words, func(i, j int) bool { return len(words[i].s) > len(words[j].s) })
	found := false
	for rest != "" {
		i := slices.IndexFunc(words, func(w word) bool { return strings.HasPrefix(rest, w.s) })
		if i < 0 {
			return false
		}
		found = found || words[i].end
		rest = rest[len(words[i].s):]
	}
	return found
}

type state int

const (
	idle state = iota
	starting
	active
	ending
)

// Bridge 把音箱和 GPT-Live 接起来：idle → starting → active → ending → idle。
// 所有字段只在主循环 Loop 里读写，别的协程用 post 排队。
type Bridge struct {
	dir      string
	dev      Device
	load     func() (*Config, error)
	sayDelay time.Duration
	nudge    time.Duration // 接通后这么久没听到用户说话，就出声告诉他在听
	queue    chan func()
	saving   int
	memory   Memory
	st       state
	c        *call
}

// call 是一通电话的状态
type call struct {
	cfg                     *Config
	mode                    Mode
	live                    *Live
	cancel                  context.CancelFunc
	player                  *Player
	diag                    *Diag
	began                   time.Time // 听到唤醒词的时刻
	answered                bool      // AI 已经出过声
	spoke                   bool      // 用户说过唤醒词以外的话
	again                   bool      // 接通前又喊了一声
	nudged                  bool      // 已经让 AI 说过“我在听”
	micPeak                 int64     // 麦克风收到的最大响度，用来查“说了话却没反应”
	early                   []byte    // 接通前用户说的话
	opened, dropping        bool
	lastSound, lastActivity time.Time
	lastDropped, dropUntil  time.Time
	user, ai                string
	userTimer, aiTimer      *time.Timer
	timers                  []*time.Timer
	transcript              []string
	childSpoke              bool
	seconds                 float64
}

func newBridge(dir string, dev Device) *Bridge {
	return &Bridge{dir: dir, dev: dev, sayDelay: 2 * time.Second, nudge: 5 * time.Second, queue: make(chan func(), 512),
		load: func() (*Config, error) { return loadConfig(dir) }}
}

func (b *Bridge) post(f func()) { b.queue <- f }

func (b *Bridge) Loop() {
	for f := range b.queue {
		f()
	}
}

// after 到点后在主循环里执行；那通电话已经结束就不执行
func (b *Bridge) after(c *call, d time.Duration, f func()) *time.Timer {
	var t *time.Timer
	t = time.AfterFunc(d, func() {
		b.post(func() {
			if b.c == c {
				f()
			}
		})
	})
	return t
}

// Keyword 自定义唤醒词：空闲时直接接通，对话中用来打断
func (b *Bridge) Keyword(word string) {
	cfg := b.config()
	if cfg == nil {
		return
	}
	english := matches(word, cfg.English.Wake)
	if !english && !matches(word, cfg.Chat.Wake) {
		return
	}
	if b.st != idle {
		b.interrupt()
	} else if english {
		b.begin(cfg, cfg.English, false)
	} else {
		b.begin(cfg, cfg.Chat, false)
	}
}

// Command 是小爱听到的整句话
func (b *Bridge) Command(text string) {
	if b.st != idle {
		// 对话中喊了“小爱同学”：小爱也听到了这句话，别让它一起回答
		go b.dev.SilenceXiaoAi()
		if b.c != nil && isFarewell(text, b.c.mode.Stop) {
			b.end("用户结束")
		}
		return
	}
	cfg := b.config()
	if cfg == nil {
		return
	}
	if matches(text, cfg.English.Start) {
		b.begin(cfg, cfg.English, true)
	} else if matches(text, cfg.Chat.Start) {
		b.begin(cfg, cfg.Chat, true)
	}
}

// config 每次都重新读，改完配置不用重启
func (b *Bridge) config() *Config {
	cfg, err := b.load()
	if err != nil {
		logf("⚠️ 配置有问题：%v", err)
		return nil
	}
	return cfg
}

// begin 开始接通。hush：小爱也听到了这句话，要让它安静；直接喊“小美”时小爱没被唤醒，不用等它
func (b *Bridge) begin(cfg *Config, mode Mode, hush bool) {
	b.st = starting
	ctx, cancel := context.WithCancel(context.Background())
	c := &call{cfg: cfg, mode: mode, cancel: cancel, began: time.Now(), diag: newDiag()}
	b.c = c
	play := func(p []byte) {
		began := time.Now()
		b.dev.Play(p)
		c.diag.Took("喇叭", time.Since(began))
	}
	c.player = &Player{send: play, lead: 500 * time.Millisecond, prebuffer: 700 * time.Millisecond,
		after: func(d time.Duration, f func()) *time.Timer { return b.after(c, d, f) }}
	logf("📞 正在接通 GPT-Live %s…", mode.Name)
	if !b.listen(c, hush) {
		go b.dev.Chime()
	}
	prompt := readText(mode.PromptFile)
	if mode.Memory && prompt != "" {
		progress := b.memory.Read(cfg.MemoryFile)
		if progress == "" {
			progress = "还没有，这是第一节课。从求助保命句开始。"
		}
		prompt += "\n\n【学习进度】\n" + progress
	}
	if prompt != "" { // 不说清楚，它会按别的时区回答“今天几号”
		now := time.Now().In(zone)
		prompt += now.Format("\n\n现在是北京时间 2006 年 1 月 2 日 15:04，星期") + string([]rune("日一二三四五六")[now.Weekday()]) + "。"
	}
	go func() {
		// 两件事同时做，缩短等待
		silenced := make(chan error, 1)
		if hush {
			go func() { silenced <- b.dev.SilenceXiaoAi() }()
		} else {
			silenced <- nil
		}
		var live *Live
		err := errors.New("提示词文件是空的：" + mode.PromptFile)
		if prompt != "" {
			live, err = dialLive(ctx, cfg, c.mode, prompt, c.diag)
		}
		if live != nil {
			b.post(func() { b.started(c, live) })
			go func() {
				live.Read(func(e *Event) { b.post(func() { b.onEvent(c, e) }) })
				b.post(func() { b.closed(c, "connection_lost") })
			}()
		}
		if e := <-silenced; e != nil {
			logf("⚠️ 没能让小爱安静：%v", e)
		}
		b.post(func() { b.ready(c, err) })
	}()
}

// listen 叮咚一声就开始收音，用户不用等接通，接通前说的话先存着。
// 小爱也被唤醒（要先让它安静）或上英语课（老师先开口）时返回 false
func (b *Bridge) listen(c *call, hush bool) bool {
	if hush || c.mode.Memory || !b.open(c) {
		return false
	}
	pcm, err := os.ReadFile(filepath.Join(b.dir, "greeting.pcm"))
	if err != nil || len(pcm) < bytesPerMs*300 || len(pcm)%2 != 0 {
		c.mode.Greeting = "用户刚刚叫了你，也听到了提示音。不要打招呼，也不要说“来啦”“我在”。用户可能已经开始说话：听到什么就直接回应；没听到就保持安静，等用户说。"
		ding := chime()
		b.dev.Play(ding) // 不经过 player，它会先攒缓冲
		c.lastSound = time.Now().Add(pcmDur(len(ding)) + chimeTail - tail)
		return true
	}
	// 放了录好的开场白，就用它代替叮咚
	c.mode.Greeting = "你刚才已经用语音对用户说了“来啦，想聊什么呀？”，用户听到了。不要再打招呼，保持安静，等用户说话。"
	c.player.Push(pcm)
	c.lastSound = time.Now().Add(c.player.Remaining())
	return true
}

func (b *Bridge) open(c *call) bool {
	if err := b.dev.Open(func(pcm []byte) {
		c.diag.Tick("麦克风")
		came := time.Now()
		b.post(func() {
			c.diag.Took("程序", time.Since(came))
			b.onMic(c, pcm)
		})
	}); err != nil {
		logf("❌ 打不开麦克风或喇叭：%v", err)
		return false
	}
	c.opened = true
	return true
}

func (b *Bridge) started(c *call, live *Live) {
	c.live = live
	if b.st != starting { // 接通途中被取消
		b.hangup(c)
	}
}

// ready：连接有了结果，小爱也安静了
func (b *Bridge) ready(c *call, err error) {
	if b.c != c {
		return
	}
	if err != nil {
		cancelled := b.st != starting
		b.finish(c)
		if !cancelled {
			b.failed(err)
		}
		return
	}
	if b.st != starting {
		return
	}
	if !c.opened && !b.open(c) {
		b.end("接通失败")
		return
	}
	b.st = active
	if len(c.early) > 0 {
		c.live.SendAudio(c.early)
	}
	logf("🟢 已接通，唤醒后 %d ms，补发 %d ms 声音", time.Since(c.began).Milliseconds(), pcmDur(len(c.early)).Milliseconds())
	c.early = nil
	c.lastActivity = time.Now()
	c.timers = append(c.timers, b.after(c, c.mode.Max, func() { b.end("达到单次时长上限") }))
	if w := c.mode.WrapUp; w > 0 && w < c.mode.Max {
		c.timers = append(c.timers, b.after(c, c.mode.Max-w, func() {
			if b.st == active {
				c.live.Instruct("还剩一分钟下课。教完手上这一句就收尾：让孩子说一遍今天学会的，具体地夸他，再说再见。不要教新内容。")
			}
		}))
	}
	b.after(c, b.nudge, func() {
		if !c.spoke && onlyName(c.user, c.mode.Wake) {
			b.imHere(c)
		}
	})
	if c.again {
		b.imHere(c)
	}
	b.checkIdle(c)
}

// onlyName：除了唤醒词什么都没说
func onlyName(s string, wake []string) bool {
	s = normalize(s)
	for _, w := range slices.SortedFunc(slices.Values(wake), func(a, b string) int { return len(b) - len(a) }) {
		s = strings.ReplaceAll(s, normalize(w), "")
	}
	return s == ""
}

// imHere：用户没听到叮咚，或以为没唤醒又喊了一声时，让 AI 出一声。AI 已经出过声就不用
func (b *Bridge) imHere(c *call) {
	if b.st != active || c.nudged || c.answered {
		return
	}
	c.nudged = true
	logf("💬 用户在等回应，提醒一声")
	c.live.Instruct("用户叫了你，但可能不知道你已经在听。现在立刻说“我在，你说。”，然后停下来听。如果用户已经说了别的话，就直接回应他。")
}

func (b *Bridge) failed(err error) {
	logf("❌ 接通失败：%v", err)
	go func() {
		time.Sleep(b.sayDelay) // 等小爱的语音服务重启完
		b.dev.Say("小美连接失败，请检查网络和中转站")
	}()
}

func (b *Bridge) checkIdle(c *call) {
	if b.st != active {
		return
	}
	if !c.speaking() && time.Since(c.lastActivity) > c.mode.Idle {
		b.end("长时间没人说话")
		return
	}
	b.after(c, 500*time.Millisecond, func() { b.checkIdle(c) })
}

// speaking：AI 的声音是否还在（或刚刚还在）喇叭里
func (c *call) speaking() bool { return time.Now().Before(c.lastSound.Add(tail)) }

func (b *Bridge) onMic(c *call, pcm []byte) {
	if b.c != c {
		return
	}
	if b.st == starting && !c.speaking() {
		// GPT-Live 允许一次补发 5 秒以内
		c.early = append(c.early, pcm...)
		c.early = c.early[max(0, len(c.early)-4000*bytesPerMs):]
	}
	if b.st != active {
		return
	}
	// 送等长的静音而不是不送：GPT-Live 需要连续的音频流来计时
	if !c.cfg.FullDuplex && c.speaking() {
		clear(pcm)
	}
	c.micPeak = max(c.micPeak, power(pcm))
	c.live.SendAudio(pcm)
}

func (b *Bridge) onEvent(c *call, e *Event) {
	if b.c != c {
		return
	}
	switch e.Type {
	case "session.output_audio.delta":
		if pcm, err := base64.StdEncoding.DecodeString(e.Delta); err == nil {
			b.onAiAudio(c, pcm)
		}
	case "session.input_transcript.delta":
		c.lastActivity = time.Now()
		c.user += e.Delta
		if c.userTimer != nil {
			c.userTimer.Stop()
		}
		// 停顿一下再判断，免得“再见到他时”被当成“再见”
		n := len(c.user)
		c.userTimer = b.after(c, utteranceGap, func() {
			if len(c.user) != n {
				return
			}
			if text := c.flushUser(); isFarewell(text, c.mode.Stop) {
				b.end("用户结束")
			}
		})
	case "session.output_transcript.delta":
		c.lastActivity = time.Now()
		c.ai += e.Delta
		if c.aiTimer != nil {
			c.aiTimer.Stop()
		}
		c.aiTimer = b.after(c, utteranceGap, c.flushAi)
	case "session.delegation.created", "response.event":
		c.lastActivity = time.Now() // 后台在查资料，不算闲置
	case "session.usage.updated":
		c.seconds = max(c.seconds, e.Usage.Seconds)
	case "session.closed":
		c.seconds = max(c.seconds, e.Usage.Seconds)
		b.closed(c, e.Reason)
	case "error":
		logf("⚠️ GPT-Live：%v", e.err())
	}
}

func (b *Bridge) onAiAudio(c *call, pcm []byte) {
	if b.st != active && b.st != starting {
		return
	}
	loud := isLoud(pcm)
	now := time.Now()
	if c.dropping {
		if now.Sub(c.lastDropped) < dropQuiet && now.Before(c.dropUntil) {
			if loud {
				c.lastDropped = now
			}
			return
		}
		c.dropping = false
	}
	if !loud {
		c.player.PushQuiet(pcm)
		return
	}
	if !c.answered {
		c.answered = true
		logf("⏱️ 第一次回话，唤醒后 %d ms", now.Sub(c.began).Milliseconds())
	}
	c.player.Push(pcm)
	c.lastSound = now.Add(c.player.Remaining())
	c.lastActivity = now
}

func (c *call) flushUser() string {
	text := strings.TrimSpace(c.user)
	c.user = ""
	if text != "" {
		logf("🧑 %s", text)
		c.childSpoke = true
		c.spoke = c.spoke || !onlyName(text, c.mode.Wake)
		c.note("孩子：" + text)
	}
	return text
}

func (c *call) flushAi() {
	text := strings.TrimSpace(c.ai)
	c.ai = ""
	if text != "" {
		logf("🤖 %s", text)
		c.note("老师：" + text)
	}
}

func (c *call) note(s string) {
	if c.mode.Memory {
		c.transcript = append(c.transcript, s)
	}
}

func (b *Bridge) interrupt() {
	c := b.c
	if b.st == starting {
		c.again = true
	}
	if b.st != active {
		return
	}
	c.lastActivity = time.Now()
	if !c.speaking() || !c.answered { // AI 还没出过声，响着的只是叮咚
		b.imHere(c)
		return
	}
	logf("✋ 打断")
	c.player.Clear()
	c.lastSound = time.Time{}
	c.dropping = true
	c.lastDropped = time.Now()
	c.dropUntil = time.Now().Add(dropMax)
	if err := b.dev.Flush(); err != nil {
		logf("⚠️ %v", err)
	}
	c.live.Instruct("用户打断了你。立刻停止刚才的话，不要接着说完，安静地听用户接下来说什么。")
}

func (b *Bridge) end(reason string) {
	if b.st != active && b.st != starting {
		return
	}
	logf("📴 结束：%s", reason)
	b.st = ending
	b.c.player.Clear()
	if b.c.live != nil {
		b.hangup(b.c)
	} else {
		b.c.cancel()
	}
}

// hangup 请求结束会话。收不到 session.closed 就强行断开，避免一直计费
func (b *Bridge) hangup(c *call) {
	c.live.send(obj{"type": "session.close"})
	c.timers = append(c.timers, b.after(c, 15*time.Second, func() { b.closed(c, "close_timeout") }))
}

func (b *Bridge) closed(c *call, reason string) {
	if b.c != c {
		return
	}
	c.flushUser()
	c.flushAi()
	gaps := ""
	if c.player.gaps > 0 {
		gaps = sprintf("，声音断供 %d 次", c.player.gaps)
	}
	if !c.childSpoke {
		gaps += sprintf("，没听到用户说话（麦克风最大响度 %.0f）", math.Sqrt(float64(c.micPeak)))
	}
	logf("⏹️ 会话结束（%s），通话 %.0f 秒，语音约 $%.3f%s", reason, c.seconds, c.seconds/60*pricePerMinute, gaps)
	if c.live != nil && c.live.lost > 0 {
		logf("⚠️ 网络堵住，丢了 %d 块麦克风声音", c.live.lost)
	}
	logf("🔎 %s", c.diag.Summary(c.live))
	b.finish(c)
	if c.mode.Memory && c.childSpoke {
		logf("📝 正在整理学习进度…")
		b.saving++
		go func() {
			err := b.memory.Save(c.cfg, strings.Join(c.transcript, "\n"))
			b.post(func() {
				b.saving--
				if err != nil {
					logf("⚠️ 学习进度没整理成功，记录已留着，下次课后再补：%v", err)
				} else {
					logf("✅ 学习进度已更新")
				}
			})
		}()
	}
}

func (b *Bridge) finish(c *call) {
	c.player.Clear()
	for _, t := range append(c.timers, c.userTimer, c.aiTimer) {
		if t != nil {
			t.Stop()
		}
	}
	c.cancel()
	if c.live != nil {
		c.live.Close()
	}
	if c.opened {
		b.dev.Close()
	}
	b.c = nil
	b.st = idle
	go freeMemory()
}
