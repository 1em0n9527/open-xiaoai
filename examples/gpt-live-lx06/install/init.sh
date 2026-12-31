#!/bin/sh
# Runs at every boot (from /etc/rc.local).
# 1. Use our login key instead of the one built into the firmware
K=/data/etc/dropbear/authorized_keys
[ -s "$K" ] && mount --bind "$K" /etc/dropbear/authorized_keys
# 2. The miio_helper in this firmware sends a wrong device number when it is
#    above 2^31, so Xiaomi's cloud rejects the speaker. Use the original one
#    (taken from the speaker's own 1.94.41 system).
H=/data/open-xiaoai/miio_helper
if [ -x "$H" ]; then
  mount --bind "$H" /usr/bin/miio_helper && /etc/init.d/miio restart
fi
# 3. Set the clock; HTTPS fails while it is wrong
i=0
while [ $i -lt 30 ] && [ "$(date +%Y)" -lt 2026 -o $i -eq 0 ]; do
  for h in time.google.com ntp.aliyun.com pool.ntp.org; do
    timeout -t 8 ntpd -n -q -p "$h" && break
  done
  i=$((i + 1))
  sleep 3
done
# 4. Keep Xiaomi's saved logs to 512 KB (2 MB by default) so kws.img fits in /data
sed 's/^DATA_LOG_SIZE_MAX=.*/DATA_LOG_SIZE_MAX=512/' /usr/sbin/easy_logcut > /tmp/easy_logcut
chmod 755 /tmp/easy_logcut && mount --bind /tmp/easy_logcut /usr/sbin/easy_logcut
# 4b. Turn off calls, Xiaomi device linking and phone casting to save memory. Wi-Fi scripts
#     restart them, so their start scripts are covered with an empty one until the next boot.
printf '#!/bin/sh\nexit 0\n' > /tmp/off.sh; chmod 755 /tmp/off.sh
for s in voip idmruntime miplay; do
  /etc/init.d/$s stop >/dev/null 2>&1
  mount --bind /tmp/off.sh /etc/init.d/$s
done
# 5. Wake-word listener
[ -x /data/open-xiaoai/start-kws.sh ] && /data/open-xiaoai/start-kws.sh >/dev/null 2>&1 &
# 6. Restart the speaker if the network stays gone (at most once an hour)
[ -x /data/open-xiaoai/netwatch.sh ] && /data/open-xiaoai/netwatch.sh >/dev/null 2>&1 &
# 7. Talk to the relay directly, using the settings in config.env. No PC needed.
cd /data/open-xiaoai || exit 0
X=/tmp/xmm
if grep -q "^OPENAI_API_KEY=." config.env 2>/dev/null; then
  mkdir -p $X
  [ -e /dev/loop1 ] || mknod /dev/loop1 b 7 1
  mount -t squashfs -o loop,ro xiaomei.img $X
  while [ -x $X/xiaomei ]; do
    nice -n -10 $X/xiaomei /data/open-xiaoai /tmp/xiaomei.log </dev/null >/tmp/xiaomei.err 2>&1
    logger -t xiaomei "ended with code $?"
    sleep 5
  done
fi
# 8. Without those settings, use the PC version at the address in server.txt
while [ -x ./client ] && [ -s server.txt ]; do
  ./client "$(cat server.txt)" >/tmp/client.log 2>&1
  sleep 5
done
