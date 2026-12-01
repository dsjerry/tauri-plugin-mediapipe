#!/usr/bin/env sh
# 把 @mediapipe/tasks-vision 自带的 WASM 运行时复制到 public/wasm（探针运行前执行一次）
set -eu
cd "$(dirname "$0")"
[ -d node_modules/@mediapipe/tasks-vision ] || npm install
mkdir -p public/wasm
cp node_modules/@mediapipe/tasks-vision/wasm/vision_wasm_internal.* public/wasm/
cp node_modules/@mediapipe/tasks-vision/wasm/vision_wasm_nosimd_internal.* public/wasm/
echo "wasm runtime copied to public/wasm/"
