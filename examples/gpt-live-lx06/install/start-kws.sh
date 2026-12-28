#!/bin/sh
# Keeps the wake-word listener running beside Xiaoai on a 128 MB speaker.
# Memory is only tight while the model loads, so Xiaoai's own listener (pns)
# is stopped for those seconds and always started again afterwards.
D=/data/open-xiaoai
X=/tmp/kwsm
L=/tmp/open-xiaoai/kws.log
started() { grep -c __STARTED__ $L 2>/dev/null; }
load() {
  /etc/init.d/pns stop
  echo 6144 > /proc/sys/vm/min_free_kbytes
  echo 3 > /proc/sys/vm/drop_caches
  echo 1 > /proc/sys/vm/compact_memory
  n=$(started)
  # If memory runs out, the kernel should drop this program first, not Xiaoai
  MALLOC_ARENA_MAX=1 MALLOC_MMAP_THRESHOLD_=65536 MALLOC_TRIM_THRESHOLD_=65536 \
    sh -c "echo 1000 > /proc/self/oom_score_adj; exec nice -n 10 $X/kws --model-type=zipformer2 --tokens=$X/tokens.txt --encoder=$X/encoder.onnx --decoder=$X/decoder.onnx --joiner=$X/joiner.onnx --keywords-file=$D/keywords.txt --provider=cpu --num-threads=1 --chunk-size=1024 noop" </dev/null &
  P=$!
  T=$(date +%s)
  i=0
  while [ $i -lt 40 ] && kill -0 $P 2>/dev/null && [ "$(started)" = "$n" ]; do sleep 1; i=$((i + 1)); done
  sleep 2
  /etc/init.d/pns start
  sleep 5
  # The large reserve is only for loading. Left on, it keeps about 9 MB unused, and the
  # speaker stalls because it has to read running programs back from flash all the time.
  echo 2048 > /proc/sys/vm/min_free_kbytes
}
mkdir -p $X
grep -q " $X " /proc/mounts || mount -t squashfs -o loop,ro $D/kws.img $X || exit 1
tries=0
while [ $tries -lt 5 ]; do
  load
  logger -t kws "listener started, pid $P, try $tries"
  wait $P
  logger -t kws "listener ended with code $?"
  # Retry soon after a one-off kill, but do not keep interrupting Xiaoai
  [ $(($(date +%s) - T)) -gt 3600 ] && tries=0
  tries=$((tries + 1))
  if [ $tries = 1 ]; then sleep 20; else sleep 300; fi
done
