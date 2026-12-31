package main

import (
	"bytes"
	"encoding/binary"
	"io"
	"math"
	"os"
	"os/exec"
	"strconv"
	"time"
)

// 全程 16 kHz、单声道、16 位小端 PCM
const (
	rate       = 16000
	bytesPerMs = rate * 2 / 1000
)

func pcmDur(n int) time.Duration { return time.Duration(n) * time.Millisecond / bytesPerMs }

// isLoud：低于这个响度当作静音。GPT-Live 没有“这句说完了”的事件，只能靠声音判断
func isLoud(pcm []byte) bool { return power(pcm) > 80*80 }

// power 是平均响度的平方
func power(pcm []byte) int64 {
	n := len(pcm) / 2
	if n == 0 {
		return 0
	}
	var sum int64
	for i := 0; i < n; i++ {
		v := int64(int16(binary.LittleEndian.Uint16(pcm[i*2:])))
		sum += v * v
	}
	return sum / int64(n)
}

// Player 按实时速度送音频，最多提前 lead，这样打断时能马上停。
// 开播前先攒 prebuffer（实测中转站的声音偶尔会停 580ms），断供后也重新攒。
type Player struct {
	send            func([]byte)
	after           func(time.Duration, func()) *time.Timer
	lead, prebuffer time.Duration
	queue           []byte
	playedUntil     time.Time // 已送出的音频预计播完的时刻
	holdUntil       time.Time // 正在攒缓冲时，最晚什么时候开播
	timer           *time.Timer
	gaps            int // 播到一半断供的次数
}

func (p *Player) Push(pcm []byte) {
	p.queue = append(p.queue, pcm...)
	p.pump()
}

// PushQuiet 静音时顺便调整缓冲：太厚就跳过，免得越聊回话越慢；变薄了就多垫一份
func (p *Player) PushQuiet(pcm []byte) {
	r := p.Remaining()
	if r > p.prebuffer+300*time.Millisecond {
		return
	}
	if r > 0 && r < p.prebuffer-100*time.Millisecond {
		p.queue = append(p.queue, pcm...)
	}
	p.Push(pcm)
}

func (p *Player) pump() {
	if p.timer != nil {
		p.timer.Stop()
		p.timer = nil
	}
	const chunk = 60 * bytesPerMs
	for len(p.queue) > 0 {
		now := time.Now()
		ahead := p.playedUntil.Sub(now)
		if ahead <= 0 {
			if p.holdUntil.IsZero() {
				p.holdUntil = now.Add(p.prebuffer)
				if !p.playedUntil.IsZero() && -ahead < time.Second {
					p.gaps++ // 隔很久才来的是新一句，不算断供
				}
			}
			if pcmDur(len(p.queue)) < p.prebuffer && now.Before(p.holdUntil) {
				p.timer = p.after(p.holdUntil.Sub(now), p.pump)
				return
			}
		}
		p.holdUntil = time.Time{}
		if ahead >= p.lead {
			p.timer = p.after(ahead-p.lead+5*time.Millisecond, p.pump)
			return
		}
		n := min(chunk, len(p.queue))
		p.send(p.queue[:n])
		if p.playedUntil.Before(now) {
			p.playedUntil = now
		}
		p.playedUntil = p.playedUntil.Add(pcmDur(n))
		p.queue = p.queue[:copy(p.queue, p.queue[n:])]
	}
}

func (p *Player) Remaining() time.Duration {
	now := time.Now()
	return max(0, p.playedUntil.Sub(now), p.holdUntil.Sub(now)) + pcmDur(len(p.queue))
}

func (p *Player) Clear() {
	if p.timer != nil {
		p.timer.Stop()
		p.timer = nil
	}
	p.queue = nil
	p.playedUntil, p.holdUntil = time.Time{}, time.Time{}
}

// Device 是音箱的硬件部分，测试时换成假的
type Device interface {
	Open(onMic func([]byte)) error
	Close()
	Play([]byte)
	Flush() error
	SilenceXiaoAi() error
	Say(string)
	Chime()
}

// Speaker 用系统自带的 aplay / arecord（写全路径：按名字查找会用到音箱旧内核没有的系统调用，每次刷一大段报错）。所有方法除 SilenceXiaoAi、Say 外都在主循环里调用
type Speaker struct {
	play, rec *exec.Cmd
	pipe      *os.File
	dropped   int
}

func pcmArgs(period, buffer int) []string {
	return []string{"--quiet", "-t", "raw", "-f", "S16_LE", "-r", strconv.Itoa(rate), "-c", "1",
		"--period-size", strconv.Itoa(period), "--buffer-size", strconv.Itoa(buffer)}
}

func (s *Speaker) startPlay() error {
	r, w, err := os.Pipe()
	if err != nil {
		return err
	}
	// -R：攒 60ms 就开播，不用等缓冲区装满，短句才不会憋着
	cmd := exec.Command("/usr/bin/aplay", append(pcmArgs(800, 4800), "-R", "60000", "-")...)
	cmd.Stdin, cmd.Stderr = r, os.Stderr
	err = cmd.Start()
	r.Close()
	if err != nil {
		w.Close()
		return err
	}
	s.play, s.pipe = cmd, w
	return nil
}

func stop(cmd *exec.Cmd) {
	if cmd != nil {
		cmd.Process.Kill()
		cmd.Wait()
	}
}

func (s *Speaker) stopPlay() {
	if s.pipe != nil {
		s.pipe.Close()
	}
	stop(s.play)
	s.play, s.pipe = nil, nil
}

func (s *Speaker) Open(onMic func([]byte)) error {
	if err := s.startPlay(); err != nil {
		return err
	}
	cmd := exec.Command("/usr/bin/arecord", append(pcmArgs(360, 1440), "-D", "noop")...)
	cmd.Stderr = os.Stderr
	r, w, err := os.Pipe()
	if err == nil {
		cmd.Stdout = w
		err = cmd.Start()
		w.Close()
		if err != nil {
			r.Close()
		}
	}
	if err != nil {
		s.stopPlay()
		return err
	}
	s.rec = cmd
	go func() {
		defer r.Close()
		for {
			buf := make([]byte, 60*bytesPerMs)
			if _, err := io.ReadFull(r, buf); err != nil {
				return
			}
			onMic(buf)
		}
	}()
	return nil
}

func (s *Speaker) Close() {
	s.stopPlay()
	stop(s.rec)
	s.rec = nil
	if s.dropped > 0 {
		logf("⚠️ 播放器来不及接收，丢了 %d 块声音", s.dropped)
		s.dropped = 0
	}
}

func (s *Speaker) Play(pcm []byte) {
	if s.pipe == nil {
		return
	}
	// 管道能装 2 秒，正常不会等；真堵住了就丢掉，不能卡住主循环
	s.pipe.SetWriteDeadline(time.Now().Add(100 * time.Millisecond))
	if _, err := s.pipe.Write(pcm); err != nil {
		s.dropped++
	}
}

// Flush 立即停声：重启 aplay，丢掉缓冲里的音频
func (s *Speaker) Flush() error {
	s.stopPlay()
	return s.startPlay()
}

func run(d time.Duration, name string, args ...string) error {
	cmd := exec.Command(name, args...)
	if err := cmd.Start(); err != nil {
		return err
	}
	t := time.AfterFunc(d, func() { cmd.Process.Kill() })
	defer t.Stop()
	return cmd.Wait()
}

// SilenceXiaoAi 让原来的小爱闭嘴。它会重启语音服务，约 1-2 秒
func (s *Speaker) SilenceXiaoAi() error {
	return run(10*time.Second, "/etc/init.d/mico_aivs_lab", "restart")
}

// Chime 听到唤醒词后马上“叮咚”一声：接通要几秒，不出声会让人以为没听到
func (s *Speaker) Chime() {
	cmd := exec.Command("/usr/bin/aplay", append(pcmArgs(800, 4800), "-")...)
	cmd.Stdin = bytes.NewReader(chime())
	if err := cmd.Start(); err == nil {
		t := time.AfterFunc(3*time.Second, func() { cmd.Process.Kill() })
		cmd.Wait()
		t.Stop()
	}
}

func chime() []byte {
	const n = rate * 14 / 100 // 每个音 140ms
	b := make([]byte, 0, n*4)
	for _, hz := range []float64{880, 1319} {
		for i := range n {
			t := float64(i) / n
			v := 14000 * math.Sin(2*math.Pi*hz*float64(i)/rate) * min(1, t*20) * (1 - t)
			b = binary.LittleEndian.AppendUint16(b, uint16(int16(v)))
		}
	}
	return b
}

// Say 用小爱自带的声音播报
func (s *Speaker) Say(text string) { run(20*time.Second, "/usr/sbin/tts_play.sh", text) }
