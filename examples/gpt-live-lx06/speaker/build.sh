#!/bin/sh
# 编译音箱上的程序并打包：sh build.sh <输出目录>。需要 Go 1.26、node、xz
set -e
cd "$(dirname "$0")"
OUT=${1:?用法：sh build.sh 输出目录}
ROOT=$(go env GOROOT | tr '\\' '/')
HERE=$(pwd -W 2>/dev/null || pwd)
printf '{"Replace":{"%s/src/crypto/internal/fips140/drbg/entropy_fips140.go":"%s/build/entropy.go.txt"}}' "$ROOT" "$HERE" > "$OUT/overlay.json"
CGO_ENABLED=0 GOOS=linux GOARCH=arm GOARM=7 go build -overlay "$OUT/overlay.json" -trimpath -ldflags "-s -w" -o "$OUT/xiaomei" .
rm "$OUT/overlay.json"
node ../install/mksquash.mjs "$OUT/xiaomei.img" 16384 "xiaomei=$OUT/xiaomei"
