#!/bin/sh
# If the router stops answering for about 25 s after it did answer, save what the kernel said and restart.
# At most one restart an hour, so a router that is really off does not cause a restart loop.
D=/data/open-xiaoai/logs
G=$(route -n | awk '$1=="0.0.0.0"{print $2; exit}')
bad=0; seen=0
while :; do
  if ping -c 1 -W 2 "${G:-192.168.0.1}" >/dev/null 2>&1; then bad=0; seen=1; else bad=$((bad + 1)); fi
  if [ $seen = 1 ] && [ $bad -ge 6 ]; then
    now=$(date +%s); last=$(cat $D/restart.time 2>/dev/null || echo 0)
    if [ $((now - last)) -gt 3600 ] || [ "$1" = test ]; then
      { date; uptime; grep -E "MemFree|MemAvail|Dirty|Slab" /proc/meminfo; ps | grep -vE " \[" | cut -c1-90; dmesg | grep -v Bluetooth | tail -150 | cut -c1-170; } > $D/restart.log 2>&1
      echo $now > $D/restart.time; sync; sleep 1; reboot; sleep 20; echo b > /proc/sysrq-trigger
    fi
  fi
  sleep 3
done
