//go:build !linux

package main

import "syscall"

func lockCode()                          {}
func majorFaults() int64                 { return 0 }
func retrans(syscall.Conn) (n, r uint32) { return }
