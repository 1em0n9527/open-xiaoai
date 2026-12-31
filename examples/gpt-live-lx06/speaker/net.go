package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/textproto"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// 自带的 HTTP 和 WebSocket 客户端。不用 net/http 和 gorilla，是因为音箱只有 128 MB 内存，程序越小越好。

const maxMessage = 4 << 20

// 记住上次的加密会话，再次接通时少一次往返
var sessions = tls.NewLRUClientSessionCache(4)

// 记住上次连上的地址，接通时不用等域名查询（音箱上要 0.1～0.5 秒）。连错机器也过不了证书校验
var known sync.Map

func dialTCP(ctx context.Context, addr string) (net.Conn, error) {
	if ip, ok := known.Load(addr); ok {
		if c, err := (&net.Dialer{Timeout: 1500 * time.Millisecond}).DialContext(ctx, "tcp", ip.(string)); err == nil {
			return c, nil
		}
		known.Delete(addr)
	}
	// 先走 IPv4：音箱每隔几秒就重设一次 IPv6 地址，实测延迟忽高忽低。IPv4 不通再随系统选
	c, err := (&net.Dialer{Timeout: 3 * time.Second}).DialContext(ctx, "tcp4", addr)
	if err != nil {
		c, err = (&net.Dialer{}).DialContext(ctx, "tcp", addr)
	}
	if err == nil {
		known.Store(addr, c.RemoteAddr().String())
	}
	return c, err
}

// dial 连接服务器，wss/https 会校验证书
func dial(ctx context.Context, u *url.URL) (net.Conn, error) {
	secure := u.Scheme == "wss" || u.Scheme == "https"
	port := u.Port()
	if port == "" {
		port = "80"
		if secure {
			port = "443"
		}
	}
	addr := net.JoinHostPort(u.Hostname(), port)
	if !secure {
		return dialTCP(ctx, addr)
	}
	raw, err := dialTCP(ctx, addr)
	if err != nil {
		return nil, err
	}
	c := tls.Client(raw, &tls.Config{ServerName: u.Hostname(), MinVersion: tls.VersionTLS12, ClientSessionCache: sessions})
	if err := c.HandshakeContext(ctx); err != nil {
		raw.Close()
		known.Delete(addr)
		return nil, err
	}
	return c, nil
}

// request 发一个请求，读回状态码和头。body 从返回的 Reader 继续读
func request(c net.Conn, method string, u *url.URL, headers [][2]string, body []byte) (*bufio.Reader, int, textproto.MIMEHeader, error) {
	var b bytes.Buffer
	fmt.Fprintf(&b, "%s %s HTTP/1.1\r\nHost: %s\r\n", method, u.RequestURI(), u.Host)
	for _, h := range headers {
		if strings.ContainsAny(h[1], "\r\n") {
			return nil, 0, nil, errors.New("请求头里有换行，请检查令牌")
		}
		fmt.Fprintf(&b, "%s: %s\r\n", h[0], h[1])
	}
	b.WriteString("\r\n")
	b.Write(body)
	if _, err := c.Write(b.Bytes()); err != nil {
		return nil, 0, nil, err
	}
	r := bufio.NewReaderSize(c, 4096)
	tp := textproto.NewReader(r)
	line, err := tp.ReadLine()
	if err != nil {
		return nil, 0, nil, err
	}
	_, rest, _ := strings.Cut(line, " ")
	code, err := strconv.Atoi(strings.TrimSpace(rest[:min(3, len(rest))]))
	if err != nil || !strings.HasPrefix(line, "HTTP/1.") {
		return nil, 0, nil, errors.New("服务器的回应不是 HTTP")
	}
	h, err := tp.ReadMIMEHeader()
	return r, code, h, err
}

// postJSON 发 JSON，返回状态码和正文
func postJSON(ctx context.Context, address, key string, body []byte) (int, []byte, error) {
	u, err := url.Parse(address)
	if err != nil {
		return 0, nil, err
	}
	c, err := dial(ctx, u)
	if err != nil {
		return 0, nil, err
	}
	defer c.Close()
	defer context.AfterFunc(ctx, func() { c.Close() })()
	r, code, h, err := request(c, "POST", u, [][2]string{{"Authorization", "Bearer " + key}, {"Content-Type", "application/json"},
		{"Content-Length", strconv.Itoa(len(body))}, {"Connection", "close"}}, body)
	if err != nil {
		return 0, nil, err
	}
	var in io.Reader = r
	if strings.EqualFold(h.Get("Transfer-Encoding"), "chunked") {
		in = &chunked{r: r}
	} else if n, err := strconv.ParseInt(h.Get("Content-Length"), 10, 64); err == nil {
		out := make([]byte, min(max(n, 0), maxMessage))
		_, err := io.ReadFull(r, out)
		return code, out, err
	}
	out, err := io.ReadAll(io.LimitReader(in, maxMessage))
	return code, out, err
}

// chunked 解开 HTTP 分块传输
type chunked struct {
	r    *bufio.Reader
	left int64
	done bool
}

func (c *chunked) Read(p []byte) (int, error) {
	if c.done {
		return 0, io.EOF
	}
	if c.left == 0 {
		line, err := c.r.ReadString('\n')
		if err != nil {
			return 0, io.ErrUnexpectedEOF
		}
		size, _, _ := strings.Cut(strings.TrimSpace(line), ";")
		if c.left, err = strconv.ParseInt(size, 16, 32); err != nil || c.left < 0 {
			return 0, errors.New("分块格式不对")
		}
		if c.left == 0 {
			c.done = true
			return 0, io.EOF
		}
	}
	n, err := c.r.Read(p[:min(int64(len(p)), c.left)])
	c.left -= int64(n)
	if err == nil && c.left == 0 {
		_, err = c.r.Discard(2)
	}
	if err == io.EOF {
		err = io.ErrUnexpectedEOF
	}
	return n, err
}

// WS 是最小的 WebSocket 客户端：只收发文本，自动回应 ping
type WS struct {
	c  net.Conn
	r  *bufio.Reader
	mu sync.Mutex
}

func dialWS(ctx context.Context, address, key string) (*WS, error) {
	u, err := url.Parse(address)
	if err != nil {
		return nil, err
	}
	c, err := dial(ctx, u)
	if err != nil {
		return nil, err
	}
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()
	nonce := make([]byte, 16)
	rand.Read(nonce)
	k := base64.StdEncoding.EncodeToString(nonce)
	r, code, h, err := request(c, "GET", u, [][2]string{{"Authorization", "Bearer " + key}, {"Connection", "Upgrade"},
		{"Upgrade", "websocket"}, {"Sec-WebSocket-Version", "13"}, {"Sec-WebSocket-Key", k}}, nil)
	sum := sha1.Sum([]byte(k + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	if err == nil && code != 101 {
		c.SetReadDeadline(time.Now().Add(time.Second))
		msg, _ := io.ReadAll(io.LimitReader(r, 300))
		err = fmt.Errorf("服务器拒绝连接：HTTP %d %s", code, strings.TrimSpace(string(msg)))
	} else if err == nil && h.Get("Sec-WebSocket-Accept") != base64.StdEncoding.EncodeToString(sum[:]) {
		err = errors.New("WebSocket 握手校验不对")
	}
	if err != nil {
		c.Close()
		return nil, err
	}
	return &WS{c: c, r: r}, nil
}

func (w *WS) Close() { w.c.Close() }

func (w *WS) write(op byte, p []byte) error {
	b := make([]byte, 0, len(p)+14)
	b = append(b, 0x80|op)
	switch {
	case len(p) < 126:
		b = append(b, 0x80|byte(len(p)))
	case len(p) < 1<<16:
		b = binary.BigEndian.AppendUint16(append(b, 0x80|126), uint16(len(p)))
	default:
		b = binary.BigEndian.AppendUint64(append(b, 0x80|127), uint64(len(p)))
	}
	var mask [4]byte
	rand.Read(mask[:])
	b = append(b, mask[:]...)
	n := len(b)
	b = append(b, p...)
	for i := range p {
		b[n+i] ^= mask[i&3]
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.c.SetWriteDeadline(time.Now().Add(10 * time.Second))
	_, err := w.c.Write(b)
	return err
}

func (w *WS) Write(text []byte) error { return w.write(1, text) }

// Read 返回下一条完整消息
func (w *WS) Read() ([]byte, error) {
	var msg []byte
	for {
		var h [8]byte
		if _, err := io.ReadFull(w.r, h[:2]); err != nil {
			return nil, err
		}
		fin, op, n := h[0]&0x80 != 0, h[0]&15, uint64(h[1]&127)
		if h[0]&0x70 != 0 || h[1]&0x80 != 0 {
			return nil, errors.New("WebSocket 帧格式不对")
		}
		if n == 126 {
			if _, err := io.ReadFull(w.r, h[:2]); err != nil {
				return nil, err
			}
			n = uint64(binary.BigEndian.Uint16(h[:2]))
		} else if n == 127 {
			if _, err := io.ReadFull(w.r, h[:8]); err != nil {
				return nil, err
			}
			n = binary.BigEndian.Uint64(h[:8])
		}
		if n > maxMessage || uint64(len(msg))+n > maxMessage || op >= 8 && n > 125 {
			return nil, errors.New("WebSocket 消息太大")
		}
		start := len(msg)
		if op >= 8 {
			start = 0
		}
		p := make([]byte, n)
		if op < 8 {
			msg = append(msg, p...)
			p = msg[start:]
		}
		if _, err := io.ReadFull(w.r, p); err != nil {
			return nil, err
		}
		switch op {
		case 8:
			w.write(8, p[:min(2, len(p))])
			return nil, io.EOF
		case 9:
			if err := w.write(10, p); err != nil {
				return nil, err
			}
		case 0, 1, 2:
			if fin {
				return msg, nil
			}
		}
	}
}
