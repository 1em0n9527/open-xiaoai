#!/bin/sh
# Replace the chat program on the speaker: update.sh <image>. The boot script that keeps it
# running is paused meanwhile, so it does not see the missing program and fall through to the PC version.
IMG=${1:?image}; SP="sh $(dirname "$0")/ssh.sh"; SUM=$(md5sum < "$IMG" | cut -c1-32)
$SP "P=\$(pidof xiaomei); [ -n \"\$P\" ] || { echo not running; exit 1; }
ps | grep -q '[a]record --quiet' && { echo in a call; exit 1; }
PP=\$(grep PPid /proc/\$P/status | tr -dc 0-9); F=/data/open-xiaoai/xiaomei.img
kill -STOP \$PP; kill \$P; sleep 2
if umount /tmp/xmm; then cat > \$F; sync; mount -t squashfs -o loop,ro \$F /tmp/xmm; else echo umount failed; fi
S=\$(md5sum \$F | cut -c1-32); echo installed \$S; [ \$S = $SUM ] && echo same || echo DIFFERENT
kill -CONT \$PP; sleep 8; echo running=\$(pidof xiaomei) kws=\$(pidof kws); df -h /data | tail -1; tail -2 /tmp/xiaomei.log" < "$IMG"
