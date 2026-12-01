#!/bin/bash
# 隔离变量：测冻结后各层 import 的启动耗时
set -e
cd "$(dirname "$0")"
export https_proxy=http://127.0.0.1:7890 http_proxy=http://127.0.0.1:7890
mkdir -p probes && cd probes

cat > p0_noop.py <<'EOF'
print("ready")
EOF
cat > p1_numpy.py <<'EOF'
import numpy
print("ready")
EOF
cat > p2_mp_vision.py <<'EOF'
import mediapipe as mp
from mediapipe.tasks.python import vision
print("ready")
EOF

for p in p0_noop p1_numpy p2_mp_vision; do
  ../.venv/bin/pyinstaller --onedir --name $p $( [ $p = p2_mp_vision ] && echo "--collect-all mediapipe --collect-all mediapipe.tasks" ) \
    --exclude-module pandas --exclude-module scipy --exclude-module tkinter --exclude-module jax --exclude-module sounddevice --exclude-module sklearn \
    --log-level ERROR --noconfirm $p.py
done

echo "=== 冻结后启动耗时（各 3 次取后两次）==="
for p in p0_noop p1_numpy p2_mp_vision; do
  bin=dist/$p/$p
  $bin >/dev/null 2>&1  # 预热
  t1=$( { /usr/bin/time -p $bin >/dev/null; } 2>&1 | awk '/real/{print $2}')
  t2=$( { /usr/bin/time -p $bin >/dev/null; } 2>&1 | awk '/real/{print $2}')
  echo "$p: ${t1}s / ${t2}s"
done

echo "=== 对照：venv 直接跑 ==="
for p in p0_noop p1_numpy p2_mp_vision; do
  t1=$( { /usr/bin/time -p ../.venv/bin/python $p.py >/dev/null 2>&1; } 2>&1 | awk '/real/{print $2}')
  t2=$( { /usr/bin/time -p ../.venv/bin/python $p.py >/dev/null 2>&1; } 2>&1 | awk '/real/{print $2}')
  echo "$p: ${t1}s / ${t2}s"
done