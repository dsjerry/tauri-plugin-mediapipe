#!/bin/bash
# 打包 sidecar（onedir 与 onefile 两种），输出体积与冷启动
set -e
cd "$(dirname "$0")"
export https_proxy=http://127.0.0.1:7890 http_proxy=http://127.0.0.1:7890

COMMON="--collect-all mediapipe --collect-all mediapipe.tasks
  --exclude-module matplotlib --exclude-module pandas --exclude-module scipy
  --exclude-module tkinter --exclude-module jax --exclude-module sounddevice --exclude-module sklearn
  --log-level ERROR --noconfirm"

echo "=== onedir ==="
.venv/bin/pyinstaller --onedir --name mediapipe-sidecar-dir $COMMON sidecar.py
du -sh dist/mediapipe-sidecar-dir

echo "=== onefile ==="
.venv/bin/pyinstaller --onefile --name mediapipe-sidecar $COMMON sidecar.py
ls -lh dist/mediapipe-sidecar

echo "=== 冷启动（各 3 次）==="
echo "-- onedir --"
for i in 1 2 3; do .venv/bin/python bench.py ./dist/mediapipe-sidecar-dir/mediapipe-sidecar-dir . 2>/dev/null; done
echo "-- onefile --"
for i in 1 2 3; do .venv/bin/python bench.py ./dist/mediapipe-sidecar . 2>/dev/null; done
