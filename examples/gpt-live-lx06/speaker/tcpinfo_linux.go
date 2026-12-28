package main

import (
	"encoding/binary"
	"syscall"
	"unsafe"
)

func tcpInfo(fd uintptr) (retrans, rttMs uint32) {
	var b [104]byte
	n := uint32(len(b))
	_, _, e := syscall.Syscall6(syscall.SYS_GETSOCKOPT, fd, syscall.IPPROTO_TCP, syscall.TCP_INFO,
		uintptr(unsafe.Pointer(&b)), uintptr(unsafe.Pointer(&n)), 0)
	if e != 0 {
		return
	}
	return binary.LittleEndian.Uint32(b[100:]), binary.LittleEndian.Uint32(b[68:]) / 1000
}
