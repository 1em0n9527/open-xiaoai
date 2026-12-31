package main

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func tone(ms int) []byte {
	b := make([]byte, ms*bytesPerMs)
	for i := 0; i < len(b)/2; i++ {
		binary.LittleEndian.PutUint16(b[i*2:], uint16(int16(8000*math.Sin(float64(i)/5))))
	}
	return b
}

func until(t *testing.T, what string, f func() bool) {
	t.Helper()
	for end := time.Now().Add(6 * time.Second); time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		if f() {
			return
		}
	}
	t.Fatalf("等不到：%s", what)
}

type fakeDev struct {
	sync.Mutex
	mic                                  func([]byte)
	played                               []byte
	opens, closes, flushes, hush, chimes int
	said                                 string
}

func (d *fakeDev) Open(f func([]byte)) error {
	d.Lock()
	defer d.Unlock()
	d.mic = f
	d.opens++
	return nil
}
func (d *fakeDev) Close()               { d.Lock(); defer d.Unlock(); d.closes++ }
func (d *fakeDev) Play(p []byte)        { d.Lock(); defer d.Unlock(); d.played = append(d.played, p...) }
func (d *fakeDev) Flush() error         { d.Lock(); defer d.Unlock(); d.flushes++; return nil }
func (d *fakeDev) SilenceXiaoAi() error { d.Lock(); defer d.Unlock(); d.hush++; return nil }
func (d *fakeDev) Chime()               { d.Lock(); defer d.Unlock(); d.chimes++ }
func (d *fakeDev) Say(s string)         { d.Lock(); defer d.Unlock(); d.said = s }
func (d *fakeDev) n() int               { d.Lock(); defer d.Unlock(); return len(d.played) }
func (d *fakeDev) get(p *int) int       { d.Lock(); defer d.Unlock(); return *p }

type rig struct {
	*testing.T
	b      *Bridge
	dev    *fakeDev
	dir    string
	mu     sync.Mutex
	ws     *websocket.Conn
	conns  int
	auth   string
	gone   bool
	events []map[string]any
	audio  [][]byte
	reqs   []map[string]any
	mode   string // reject、stall
	reply  func() (int, string, string)
}

func newRig(t *testing.T, env string, mode string) *rig {
	t.Parallel()
	r := &rig{T: t, dev: &fakeDev{}, dir: t.TempDir(), mode: mode}
	srv := httptest.NewServer(http.HandlerFunc(r.serve))
	for _, f := range []string{"prompt.txt", "prompt-english.txt"} {
		s, err := os.ReadFile("../" + f)
		if err != nil {
			t.Fatal(err)
		}
		os.WriteFile(filepath.Join(r.dir, f), s, 0o644)
	}
	url := "ws" + strings.TrimPrefix(srv.URL, "http") + "/v1/live/sessions"
	os.WriteFile(filepath.Join(r.dir, "config.env"), []byte("# 注释\r\nOPENAI_API_KEY=test-key\r\nLIVE_URL="+url+"\r\n"+env), 0o600)
	r.b = newBridge(r.dir, r.dev)
	r.b.sayDelay = 10 * time.Millisecond
	go r.b.Loop()
	t.Cleanup(func() {
		r.b.post(func() { r.b.end("测试结束") })
		until(t, "清理", func() bool { return r.st() == idle && r.saved() })
		srv.CloseClientConnections()
		srv.Close()
	})
	return r
}

func (r *rig) serve(w http.ResponseWriter, q *http.Request) {
	if q.Method == "POST" {
		var m map[string]any
		raw, _ := io.ReadAll(q.Body)
		json.Unmarshal(raw, &m)
		m["path"], m["auth"] = q.URL.Path, q.Header.Get("Authorization")
		r.mu.Lock()
		r.reqs = append(r.reqs, m)
		code, status, text := r.reply()
		r.mu.Unlock()
		w.WriteHeader(code)
		json.NewEncoder(w).Encode(obj{"status": status, "error": obj{"message": "quota"},
			"output": []obj{{"type": "reasoning"}, {"type": "message", "content": []obj{{"text": text}}}}})
		return
	}
	up := websocket.Upgrader{}
	ws, err := up.Upgrade(w, q, nil)
	if err != nil {
		return
	}
	r.mu.Lock()
	r.ws, r.auth, r.gone = ws, q.Header.Get("Authorization"), false
	r.conns++
	r.mu.Unlock()
	for {
		var m map[string]any
		if ws.ReadJSON(&m) != nil {
			r.mu.Lock()
			r.gone = true
			r.mu.Unlock()
			return
		}
		r.mu.Lock()
		if m["type"] == "session.input_audio.append" {
			p, _ := base64.StdEncoding.DecodeString(m["audio"].(string))
			r.audio = append(r.audio, p)
		} else {
			r.events = append(r.events, m)
		}
		r.mu.Unlock()
		switch {
		case m["type"] == "session.start" && r.mode == "reject":
			r.push(obj{"type": "error", "error": obj{"code": "invalid_model", "message": "no access"}})
		case m["type"] == "session.start" && r.mode != "stall":
			r.push(obj{"type": "session.started"})
		case m["type"] == "session.close":
			r.push(obj{"type": "session.closed", "reason": "close_requested", "usage": obj{"seconds": 12}})
		}
	}
}

func (r *rig) push(v obj) { r.mu.Lock(); defer r.mu.Unlock(); r.ws.WriteJSON(v) }
func (r *rig) speak(p []byte) {
	r.push(obj{"type": "session.output_audio.delta", "delta": base64.StdEncoding.EncodeToString(p)})
}
func (r *rig) hear(s string) { r.push(obj{"type": "session.input_transcript.delta", "delta": s}) }
func (r *rig) kws(s string)  { r.b.post(func() { r.b.Keyword(s) }) }
func (r *rig) asr(s string)  { r.b.post(func() { r.b.Command(s) }) }
func (r *rig) st() (s state) { c := make(chan state); r.b.post(func() { c <- r.b.st }); return <-c }
func (r *rig) saved() bool {
	c := make(chan bool)
	r.b.post(func() { c <- r.b.saving == 0 })
	return <-c
}
func (r *rig) wait(s state) {
	r.Helper()
	until(r.T, sprintf("状态 %d", s), func() bool { return r.st() == s })
}
func (r *rig) heard() int { r.mu.Lock(); defer r.mu.Unlock(); return len(r.audio) }
func (r *rig) connect()   { r.Helper(); r.kws("小美"); r.wait(active) }
func (r *rig) find(typ, text string) (n int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, e := range r.events {
		raw, _ := json.Marshal(e)
		if e["type"] == typ && strings.Contains(string(raw), text) {
			n++
		}
	}
	return
}

func TestCall(t *testing.T) {
	r := newRig(t, "", "")
	r.asr("今天天气怎么样")
	r.kws("小丽")
	time.Sleep(50 * time.Millisecond)
	if r.conns != 0 {
		t.Fatal("无关的话不应接通")
	}
	r.asr("打开聊天。")
	r.kws("小美")
	r.wait(active)
	s := r.events[0]["session"].(map[string]any)
	if r.conns != 1 || r.auth != "Bearer test-key" || s["model"] != "gpt-live-1.2" ||
		!strings.HasPrefix(s["instructions"].(string), readText("../prompt.txt")+"\n\n现在是北京时间 20") || s["speech_eagerness"] != "medium" || r.find("session.start", "web_search") != 1 {
		t.Fatal("会话参数不对", r.conns, s)
	}
	voice := tone(60)
	r.dev.mic(bytes.Clone(voice))
	until(t, "麦克风", func() bool { return r.heard() == 1 })
	if !bytes.Equal(r.audio[0], voice) {
		t.Fatal("麦克风声音被改动")
	}
	before := r.dev.n()
	answer := tone(300)
	r.speak(answer)
	until(t, "播放", func() bool { return r.dev.n() == before+len(answer) })
	if !bytes.Equal(r.dev.played[before:], answer) {
		t.Fatal("播放的声音被改动")
	}
	r.hear("再")
	r.hear("见。")
	r.wait(idle)
	if r.dev.closes != 1 || r.dev.hush != 1 {
		t.Fatal("没关声卡或没让小爱安静")
	}
	until(t, "断开", func() bool { r.mu.Lock(); defer r.mu.Unlock(); return r.gone })
	r.connect() // 能再次接通
	if r.dev.get(&r.dev.hush) != 1 || r.dev.get(&r.dev.chimes) != 1 || !bytes.HasSuffix(r.dev.played, chime()) {
		t.Fatal("直接喊小美不用等小爱安静，且每次都要有提示音")
	}
}

func TestListenAtChime(t *testing.T) {
	r := newRig(t, "", "stall")
	r.kws("小美")
	until(t, "没接通就叮咚", func() bool { return r.dev.n() == len(chime()) })
	r.dev.mic(tone(60)) // 叮咚还在响，不能收
	time.Sleep(600 * time.Millisecond)
	r.dev.mic(tone(120))
	if r.st() != starting || r.dev.get(&r.dev.opens) != 1 {
		t.Fatal("应还在接通，且已经开麦")
	}
	r.kws("小美") // 等不及又喊一次，不能影响这通电话，接通后要回应
	r.push(obj{"type": "session.started"})
	r.wait(active)
	until(t, "补发接通前说的话", func() bool { return r.heard() == 1 })
	if !bytes.Equal(r.audio[0], tone(120)) || r.find("session.start", "不要打招呼") != 1 || r.dev.get(&r.dev.opens) != 1 {
		t.Fatal("补发的声音或开场设置不对")
	}
	until(t, "回应第二声", func() bool { return r.find("session.instructions.append", "我在，你说") == 1 })
	r.dev.mic(tone(60))
	until(t, "接通后继续收", func() bool { return r.heard() == 2 })
	if !isLoud(r.audio[1]) {
		t.Fatal("接通后不该是静音")
	}
}

func TestRecordedGreeting(t *testing.T) {
	r := newRig(t, "", "stall")
	hello := tone(800)
	os.WriteFile(filepath.Join(r.dir, "greeting.pcm"), hello, 0o644)
	r.kws("小美")
	until(t, "没接通就先播开场白", func() bool { return r.dev.n() == len(hello) })
	r.dev.mic(tone(60)) // 开场白还在响，不能收
	time.Sleep(1400 * time.Millisecond)
	r.dev.mic(tone(60))
	r.dev.mic(tone(60))
	if r.st() != starting || r.dev.get(&r.dev.chimes) != 0 {
		t.Fatal("应还在接通，且不用再叮咚")
	}
	r.push(obj{"type": "session.started"})
	r.wait(active)
	until(t, "补发接通前说的话", func() bool { return r.heard() == 1 })
	if !bytes.Equal(r.audio[0], append(tone(60), tone(60)...)) || r.find("session.start", "不要再打招呼") != 1 || r.dev.get(&r.dev.opens) != 1 {
		t.Fatal("补发的声音或开场设置不对")
	}
	r.b.post(func() { r.b.end("结束") })
	r.wait(idle)
	if r.dev.get(&r.dev.closes) != 1 {
		t.Fatal("没关声卡")
	}
}

func TestImHere(t *testing.T) {
	r := newRig(t, "WAKE_WORDS=小美,小美同学", "")
	const say = "我在，你说"
	r.b.post(func() { r.b.nudge = 300 * time.Millisecond })
	r.connect()
	r.hear("小美。小美同学") // 只喊名字不算说过话
	until(t, "没人说话时提醒", func() bool { return r.find("session.instructions.append", say) == 1 })
	r.kws("小美")
	r.b.post(func() { r.b.end("结束") })
	r.wait(idle)
	r.b.post(func() { r.b.nudge = time.Minute })
	r.connect()
	r.kws("小美")
	until(t, "又喊一声时回应", func() bool { return r.find("session.instructions.append", say) == 2 })
	r.b.post(func() { r.b.end("结束") })
	r.wait(idle)
	r.b.post(func() { r.b.nudge = 300 * time.Millisecond })
	r.connect()
	r.hear("你好")
	until(t, "听到你好", func() bool {
		c := make(chan bool)
		r.b.post(func() { c <- r.b.c.user != "" })
		return <-c
	})
	time.Sleep(500 * time.Millisecond)
	if r.find("session.instructions.append", say) != 2 {
		t.Fatal("用户说过话就不该再提醒")
	}
}

func TestMuteWhileSpeaking(t *testing.T) {
	r := newRig(t, "", "")
	r.connect()
	before := r.dev.n()
	r.speak(tone(300))
	until(t, "播放", func() bool { return r.dev.n() > before })
	r.dev.mic(tone(60))
	until(t, "静音帧", func() bool { return r.heard() == 1 })
	if !bytes.Equal(r.audio[0], make([]byte, 60*bytesPerMs)) {
		t.Fatal("AI 说话时应送静音")
	}
	time.Sleep(1100 * time.Millisecond)
	r.dev.mic(tone(60))
	until(t, "恢复收音", func() bool { return r.heard() == 2 })
	if !isLoud(r.audio[1]) {
		t.Fatal("没恢复收音")
	}
}

func TestIdleDespiteSilence(t *testing.T) {
	r := newRig(t, "IDLE_SECONDS=1", "")
	r.connect()
	stop := make(chan bool)
	defer close(stop)
	go func() {
		for {
			select {
			case <-stop:
				return
			case <-time.After(60 * time.Millisecond):
				r.speak(make([]byte, 1920))
			}
		}
	}()
	r.wait(idle)
}

func TestInterrupt(t *testing.T) {
	r := newRig(t, "", "")
	r.connect()
	r.speak(tone(3000))
	until(t, "播放中", func() bool { return r.dev.n() > len(chime())+5000 })
	r.kws("小美")
	until(t, "打断", func() bool { return r.find("session.instructions.append", "打断") == 1 })
	before := r.dev.n()
	if r.dev.get(&r.dev.flushes) != 1 {
		t.Fatal("没清空喇叭")
	}
	r.speak(tone(120))
	time.Sleep(200 * time.Millisecond)
	if r.dev.n() != before {
		t.Fatal("旧回答应丢弃")
	}
	time.Sleep(700 * time.Millisecond)
	r.speak(tone(120))
	until(t, "新回答", func() bool { return r.dev.n() > before })
	r.asr("小爱同学。拜拜")
	r.wait(idle)
}

func (r *rig) lesson(text string) {
	r.Helper()
	r.kws("英语老师")
	r.wait(active)
	r.push(obj{"type": "session.output_transcript.delta", "delta": "跟我说 help"})
	r.hear(text)
	time.Sleep(100 * time.Millisecond)
	r.b.post(func() { r.b.end("下课") })
	r.wait(idle)
	until(r.T, "整理", r.saved)
}

func TestLessonMemory(t *testing.T) {
	r := newRig(t, "", "")
	file := filepath.Join(r.dir, "memory", "english.md")
	r.reply = func() (int, string, string) { return 429, "", "" }
	r.lesson("first lesson")
	r.reply = func() (int, string, string) { return 200, "incomplete", "不完整" }
	r.lesson("second lesson")
	if readText(file) != "" || r.find("session.start", "first lesson") != 1 {
		t.Fatal("失败时应保留记录并给老师看，且不写进度")
	}
	r.reply = func() (int, string, string) {
		return 200, "completed", "# 进度\n## 下次计划\n复习 help\n## 家长备注\n模型乱写的"
	}
	r.lesson("third lesson")
	last := r.reqs[2]
	in := last["input"].(string)
	if last["path"] != "/v1/responses" || last["auth"] != "Bearer test-key" || last["model"] != "gpt-6-luna" ||
		!strings.Contains(in, "孩子：first lesson") || !strings.Contains(in, "second lesson") || !strings.Contains(in, "老师：跟我说 help") {
		t.Fatal("整理请求不对", last)
	}
	s := readText(file)
	if !strings.Contains(s, "复习 help") || strings.Contains(s, "模型乱写的") || readText(file+".pending") != "" {
		t.Fatal("进度不对", s)
	}
	os.WriteFile(file, []byte(s+"\n这周教动物\n"), 0o644)
	r.lesson("cat")
	if s = readText(file); !strings.Contains(s, "这周教动物") || r.find("session.start", "这周教动物") != 1 {
		t.Fatal("家长备注丢了", s)
	}
	if r.find("session.start", "web_search") != 0 || r.find("session.start", "小学低年级") != 4 {
		t.Fatal("英语课参数不对")
	}
}

func TestChatNotSaved(t *testing.T) {
	r := newRig(t, "", "")
	r.connect()
	r.hear("你好")
	time.Sleep(50 * time.Millisecond)
	r.b.post(func() { r.b.end("结束") })
	r.wait(idle)
	if len(r.reqs) != 0 {
		t.Fatal("普通聊天不应整理进度")
	}
}

func TestWrapUp(t *testing.T) {
	r := newRig(t, "ENGLISH_MAX_SECONDS=61", "")
	r.reply = func() (int, string, string) { return 500, "", "" }
	r.asr("学英语")
	until(t, "收尾提醒", func() bool { return r.find("session.instructions.append", "还剩一分钟") == 1 })
	r.hear("下课")
	r.wait(idle)
}

func TestFarewell(t *testing.T) {
	stop := list("再见,拜拜,退出聊天")
	for s, want := range map[string]bool{"拜拜": true, "拜拜,再见": true, "小爱同学 。拜拜": true, "好啦，再见小美": true, "再见。": true,
		"再见到他的时候": false, "拜拜用日语怎么说": false, "小美小美": false, "好的谢谢": false, "": false, "。": false} {
		if isFarewell(s, stop) != want {
			t.Error(s, "应为", want)
		}
	}
}

func TestGoodbyeInSentence(t *testing.T) {
	r := newRig(t, "", "")
	r.connect()
	r.hear("再见")
	time.Sleep(300 * time.Millisecond)
	r.hear("用英语怎么说")
	time.Sleep(1300 * time.Millisecond)
	if r.st() != active {
		t.Fatal("不应挂断")
	}
}

func TestConnectFailure(t *testing.T) {
	r := newRig(t, "", "reject")
	r.kws("小美")
	until(t, "语音提示", func() bool { r.dev.Lock(); defer r.dev.Unlock(); return r.dev.said != "" })
	if r.st() != idle || r.dev.opens != 1 || r.dev.closes != 1 {
		t.Fatal("失败后应回到空闲")
	}
	r.kws("小美")
	until(t, "重试", func() bool { r.mu.Lock(); defer r.mu.Unlock(); return r.conns == 2 })
}

func TestCancelWhileConnecting(t *testing.T) {
	r := newRig(t, "", "stall")
	r.kws("小美")
	until(t, "开始接通", func() bool { return r.find("session.start", "") == 1 })
	r.asr("再见")
	r.wait(idle)
	until(t, "断开", func() bool { r.mu.Lock(); defer r.mu.Unlock(); return r.gone })
	if r.dev.said != "" {
		t.Fatal("主动取消不该报错")
	}
}

func TestServerDrops(t *testing.T) {
	r := newRig(t, "", "")
	r.connect()
	r.mu.Lock()
	r.ws.Close()
	r.mu.Unlock()
	r.wait(idle)
	if r.dev.get(&r.dev.closes) != 1 {
		t.Fatal("没关声卡")
	}
	r.connect()
}

func TestPlayer(t *testing.T) {
	t.Parallel()
	jobs := make(chan func(), 50)
	sent := 0
	mk := func() *Player {
		sent = 0
		return &Player{send: func(p []byte) { sent += len(p) }, lead: 500 * time.Millisecond, prebuffer: 350 * time.Millisecond,
			after: func(d time.Duration, f func()) *time.Timer { return time.AfterFunc(d, func() { jobs <- f }) }}
	}
	spin := func(d time.Duration) {
		for end := time.After(d); ; {
			select {
			case f := <-jobs:
				f()
			case <-end:
				return
			}
		}
	}
	p := mk()
	p.Push(tone(2000))
	if sent > 560*bytesPerMs {
		t.Fatal("一次送太多", sent/bytesPerMs)
	}
	spin(500 * time.Millisecond)
	if ms := sent / bytesPerMs; ms < 900 || ms > 1120 {
		t.Fatal("速度不对", ms)
	}
	p.Clear()

	p = mk()
	p.Push(tone(100))
	if sent != 0 {
		t.Fatal("没攒够就开播了")
	}
	for _, w := range []int{100, 100, 100, 300, 0, 0, 250, 50, 50} { // 到得忽快忽慢
		spin(time.Duration(w) * time.Millisecond)
		p.Push(tone(100))
	}
	if p.gaps != 0 || sent == 0 {
		t.Fatal("断供", p.gaps, sent)
	}
	spin(900 * time.Millisecond)
	before := sent
	p.Push(tone(50)) // 很短的一句，攒不满也要播出来
	spin(450 * time.Millisecond)
	if sent-before != 50*bytesPerMs {
		t.Fatal("短句没播", sent-before)
	}
}

func TestFollow(t *testing.T) {
	t.Parallel()
	dir, _ := os.MkdirTemp("", "follow") // follow 一直开着文件，Windows 上删不掉，不能用 t.TempDir
	t.Cleanup(func() { os.RemoveAll(dir) })
	path := filepath.Join(dir, "log")
	os.WriteFile(path, []byte("old\n"), 0o644)
	got := make(chan string, 10)
	go follow(path, 5*time.Millisecond, func(s string) { got <- s })
	time.Sleep(100 * time.Millisecond)
	want := func(s string) {
		t.Helper()
		select {
		case g := <-got:
			if g != s {
				t.Fatalf("要 %q，得到 %q", s, g)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("没等到", s)
		}
	}
	add := func(s string) {
		f, _ := os.OpenFile(path, os.O_APPEND|os.O_WRONLY|os.O_CREATE, 0o644)
		f.WriteString(s)
		f.Close()
	}
	add("123@小")
	time.Sleep(30 * time.Millisecond)
	add("美\nb\n")
	want("123@小美")
	want("b")
	os.WriteFile(path, []byte("n\n"), 0o644) // 清空重写
	want("n")
	if parseKeyword("123@小美") != "小美" || parseKeyword("1@__STARTED__") != "" {
		t.Fatal("唤醒词解析")
	}
}

func TestParseInstruction(t *testing.T) {
	line := func(final, vad bool, text string) string {
		b, _ := json.Marshal(obj{"header": obj{"namespace": "SpeechRecognizer", "name": "RecognizeResult"},
			"payload": obj{"is_final": final, "is_vad_begin": vad, "results": []obj{{"text": text}}}})
		return string(b)
	}
	for _, c := range []struct {
		s    string
		wake bool
		text string
	}{{line(false, false, ""), true, ""}, {line(false, true, ""), false, ""}, {line(false, true, "打"), false, ""}, {line(true, true, "打开聊天"), false, "打开聊天"}, {"RecognizeResult坏", false, ""}} {
		if w, s := parseInstruction(c.s); w != c.wake || s != c.text {
			t.Error(c.s, w, s)
		}
	}
}
