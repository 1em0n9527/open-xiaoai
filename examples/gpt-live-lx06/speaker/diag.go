package main

import (
	"crypto/tls"
	"strings"
	"sync"
	"syscall"
	"time"
)

const slow = 400 * time.Millisecond // 停这么久就可能听出来

// Diag 记下一通电话里哪个环节停过，用来查卡顿
type Diag struct {
	mu     sync.Mutex
	order  []string
	last   map[string]time.Time
	max    map[string]time.Duration
	count  map[string]int
	faults int64
}

func newDiag() *Diag {
	return &Diag{last: map[string]time.Time{}, max: map[string]time.Duration{}, count: map[string]int{}, faults: majorFaults()}
}

// Took 某个环节的一步花了多久
func (d *Diag) Took(what string, t time.Duration) {
	if t < slow {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.count[what] == 0 {
		d.order = append(d.order, what)
	}
	d.count[what]++
	d.max[what] = max(d.max[what], t)
	if d.count[what] <= 5 {
		logf("🐢 %s停了 %d ms", what, t.Milliseconds())
	}
}

// Tick 本该连续不断的数据又来了一份
func (d *Diag) Tick(what string) {
	now := time.Now()
	d.mu.Lock()
	last := d.last[what]
	d.last[what] = now
	d.mu.Unlock()
	if !last.IsZero() {
		d.Took(what, now.Sub(last))
	}
}

func (d *Diag) Summary(l *Live) string {
	d.mu.Lock()
	defer d.mu.Unlock()
	var out []string
	for _, w := range d.order {
		out = append(out, sprintf("%s停 %d 次、最长 %d ms", w, d.count[w], d.max[w].Milliseconds()))
	}
	n, rtt := l.netStats()
	return strings.Join(append(out, sprintf("读盘 %d 次，重传 %d 次，往返 %d ms", majorFaults()-d.faults, n, rtt)), "；")
}

// netStats 返回连接的重传次数和往返毫秒
func (l *Live) netStats() (n, rtt uint32) {
	if l == nil {
		return
	}
	raw := l.ws.c
	if t, ok := raw.(*tls.Conn); ok {
		raw = t.NetConn()
	}
	if s, ok := raw.(syscall.Conn); ok {
		n, rtt = retrans(s)
	}
	return
}
