package main

import (
	"bufio"
	"os"
	"strconv"
	"strings"
	"syscall"
)

// lockCode 让程序代码用过一次就留在内存里。
// 音箱内存小，闲置时系统会清掉代码，接通时再从压缩镜像读回来，光加密握手就要多花 1 秒。
func lockCode() {
	exe, err := os.Readlink("/proc/self/exe")
	f, err2 := os.Open("/proc/self/maps")
	if err != nil || err2 != nil {
		return
	}
	defer f.Close()
	const mlock2, onFault = 390, 1 // 32 位 ARM 的系统调用号；只锁用到的部分
	if strconv.IntSize != 32 {
		return
	}
	for s := bufio.NewScanner(f); s.Scan(); {
		p := strings.Fields(s.Text())
		if len(p) < 6 || p[5] != exe || strings.Contains(p[1], "w") {
			continue
		}
		a, b, _ := strings.Cut(p[0], "-")
		from, _ := strconv.ParseUint(a, 16, 32)
		to, _ := strconv.ParseUint(b, 16, 32)
		if _, _, e := syscall.Syscall(mlock2, uintptr(from), uintptr(to-from), onFault); e != 0 {
			logf("⚠️ 代码没能留在内存里：%v", e)
			return
		}
	}
}

func majorFaults() int64 {
	var r syscall.Rusage
	syscall.Getrusage(syscall.RUSAGE_SELF, &r)
	return int64(r.Majflt)
}

// retrans 返回连接的重传次数和往返毫秒
func retrans(c syscall.Conn) (n, rtt uint32) {
	raw, err := c.SyscallConn()
	if err != nil {
		return
	}
	raw.Control(func(fd uintptr) { n, rtt = tcpInfo(fd) })
	return
}
