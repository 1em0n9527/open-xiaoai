// 小美：运行在音箱上，直接连接 GPT-Live（或 new-api 中转站），不需要电脑。
package main

import (
	"bufio"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/signal"
	"runtime/debug"
	"strings"
	"sync"
	"syscall"
	"time"
)

var sprintf = fmt.Sprintf

// 日志写在内存盘，超过 64 KB 就换新文件，只留上一份
var logger struct {
	sync.Mutex
	path string
	f    *os.File
	n    int
}

func logf(format string, a ...any) {
	line := time.Now().In(zone).Format("01-02 15:04:05 ") + fmt.Sprintf(format, a...) + "\n"
	logger.Lock()
	defer logger.Unlock()
	if logger.path == "" {
		fmt.Print(line)
		return
	}
	if logger.f == nil || logger.n > 64<<10 {
		if logger.f != nil {
			logger.f.Close()
			os.Rename(logger.path, logger.path+".old")
		}
		logger.f, _ = os.Create(logger.path)
		logger.n = 0
	}
	n, _ := logger.f.WriteString(line)
	logger.n += n
}

func freeMemory() { debug.FreeOSMemory() }

// follow 跟着日志文件读新行；文件被删掉重建或清空时从头读
func follow(path string, every time.Duration, on func(string)) {
	var f *os.File
	var r *bufio.Reader
	var info os.FileInfo
	var off int64
	var part string
	first := true
	for ; ; time.Sleep(every) {
		now, err := os.Stat(path)
		if err != nil {
			first = false
			continue
		}
		if f == nil || !os.SameFile(info, now) || now.Size() < off {
			if f != nil {
				f.Close()
				f = nil
			}
			if f, err = os.Open(path); err != nil {
				f = nil
				continue
			}
			info, off, part = now, 0, ""
			if first { // 程序启动前的旧内容不算
				off, _ = f.Seek(0, io.SeekEnd)
			}
			r = bufio.NewReader(f)
		}
		first = false
		for {
			s, err := r.ReadString('\n')
			off += int64(len(s))
			part += s
			if err != nil {
				break
			}
			on(strings.TrimSpace(part))
			part = ""
		}
	}
}

// parseKeyword 解析唤醒词程序写的“毫秒@词”
func parseKeyword(line string) string {
	_, word, _ := strings.Cut(line, "@")
	if strings.HasPrefix(word, "__") {
		return ""
	}
	return word
}

// parseInstruction 从小爱的日志里取出：喊了“小爱同学”（wake），或识别完的一句话
func parseInstruction(line string) (wake bool, text string) {
	if !strings.Contains(line, "RecognizeResult") {
		return
	}
	var m struct {
		Header  struct{ Namespace, Name string }
		Payload struct {
			Final    bool `json:"is_final"`
			VadBegin bool `json:"is_vad_begin"`
			Results  []struct{ Text string }
		}
	}
	if json.Unmarshal([]byte(line), &m) != nil || m.Header.Namespace != "SpeechRecognizer" || m.Header.Name != "RecognizeResult" {
		return
	}
	if len(m.Payload.Results) > 0 {
		text = m.Payload.Results[0].Text
	}
	if text == "" {
		return !m.Payload.VadBegin, ""
	}
	if !m.Payload.Final {
		text = ""
	}
	return
}

func main() {
	if len(os.Args) < 2 {
		fmt.Println("用法：xiaomei <配置目录> [日志文件]")
		os.Exit(2)
	}
	debug.SetGCPercent(40)
	debug.SetMemoryLimit(10 << 20)
	if len(os.Args) > 2 {
		logger.path = os.Args[2]
	}
	b := newBridge(os.Args[1], &Speaker{})
	if logger.path == "check" {
		logger.path = ""
		if cfg := b.config(); cfg != nil {
			warm(cfg)
			check(cfg)
		}
		return
	}
	lockCode()
	if cfg := b.config(); cfg != nil {
		logf("🔊 已启动，喊“%s”聊天，喊“%s”上英语课", strings.Join(cfg.Chat.Wake, "”“"), strings.Join(cfg.English.Wake, "”“"))
	}
	go func() {
		x509.SystemCertPool()
		for { // 服务器的加密会话会过期，隔几小时重新热身
			wait := 4 * time.Hour
			if cfg := b.config(); cfg != nil {
				if err := warm(cfg); err != nil {
					wait = time.Minute
				}
			}
			freeMemory()
			time.Sleep(wait)
		}
	}()
	go follow("/tmp/open-xiaoai/kws.log", 50*time.Millisecond, func(s string) {
		if w := parseKeyword(s); w != "" {
			b.post(func() { b.Keyword(w) })
		}
	})
	go follow("/tmp/mico_aivs_lab/instruction.log", 100*time.Millisecond, func(s string) {
		wake, text := parseInstruction(s)
		if wake {
			b.post(b.interrupt)
		} else if text != "" {
			b.post(func() { b.Command(text) })
		}
	})
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		<-sig
		b.post(func() { b.end("程序退出") })
		for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(50 * time.Millisecond) {
			done := make(chan bool, 1)
			b.post(func() { done <- b.st == idle && b.saving == 0 })
			if <-done {
				break
			}
		}
		os.Exit(0)
	}()
	b.Loop()
}
