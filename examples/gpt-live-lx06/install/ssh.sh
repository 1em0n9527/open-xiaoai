#!/bin/sh
# 用密钥登录音箱执行命令：SPEAKER=音箱IP sh ssh.sh '<命令>'
exec ssh -o BatchMode=yes -o LogLevel=ERROR -o HostKeyAlgorithms=+ssh-rsa -o PubkeyAcceptedAlgorithms=+ssh-rsa -o ConnectTimeout=8 -i "${KEY:-$HOME/.ssh/xiaoai_lx06}" "root@${SPEAKER:?先设置 SPEAKER=音箱IP}" "$@"
