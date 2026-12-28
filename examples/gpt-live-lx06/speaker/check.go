package main

import (
	"context"
	"crypto/tls"
	"fmt"
	"net/url"
	"syscall"
	"time"
)

// warm 提前走一遍加密连接：读好代码和证书，记住服务器地址和加密会话。不带令牌，不产生费用
func warm(cfg *Config) error {
	u, err := url.Parse(cfg.URL)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	c, err := dial(ctx, u)
	if err != nil {
		return err
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(10 * time.Second))
	root := *u
	root.Path, root.RawQuery = "/", ""
	_, _, _, err = request(c, "HEAD", &root, [][2]string{{"Connection", "close"}}, nil)
	return err
}

// check 不出声地接通几次并计时，用来查接通慢在哪：xiaomei <配置目录> check。会产生几秒的费用
func check(cfg *Config) {
	for i := 1; i <= 3; i++ {
		faults, began := majorFaults(), time.Now()
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		l, err := dialLive(ctx, cfg, cfg.Chat, "你是小美，用中文简短聊天。")
		if err != nil {
			fmt.Println("失败：", err)
		} else {
			total := time.Since(began)
			raw := l.ws.c
			if t, ok := raw.(*tls.Conn); ok {
				raw = t.NetConn()
			}
			var n, rtt uint32
			if s, ok := raw.(syscall.Conn); ok {
				n, rtt = retrans(s)
			}
			fmt.Printf("第 %d 次共 %d ms，读盘 %d 次，重传 %d 次，往返 %d ms\n", i, total.Milliseconds(), majorFaults()-faults, n, rtt)
			l.send(obj{"type": "session.close"})
			time.Sleep(500 * time.Millisecond)
			l.Close()
		}
		cancel()
		time.Sleep(time.Second)
	}
}
