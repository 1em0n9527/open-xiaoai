# On the speaker: let Xiaoai's voice say the wake words and count what the listener hears. The chat program is paused, so no call starts.
L=/tmp/open-xiaoai/kws.log; X=$(pidof xiaomei); kill -STOP $X
say(){ a=$(wc -l < $L); ubus call mibrain text_to_speech "{\"text\":\"$1\",\"save\":0}" >/dev/null; sleep $2; echo "$1 => $(tail -n +$((a+1)) $L | cut -d@ -f2 | tr '\n' ' ')"; }
for w in 小美 小美同学 你好小美 英语老师 小美 小美同学 你好小美 英语老师; do say $w 6; done; say 今天天气很好我们去公园玩吧 6
: > $L; sleep 1; kill -CONT $X; grep State /proc/$X/status
