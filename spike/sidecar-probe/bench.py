#!/usr/bin/env python3
"""测量 sidecar：冷启动耗时 + 单帧推理耗时（含 JSON/base64 编解码开销）。"""
import base64
import json
import subprocess
import sys
import time

import numpy as np

sidecar = sys.argv[1]
models = sys.argv[2]

# 目录 = venv 模式（python sidecar.py）；文件 = 打包后的单文件可执行
if sidecar.endswith("/"):
    cmd = [sidecar + ".venv/bin/python", sidecar + "sidecar.py", models]
else:
    cmd = [sidecar, models]

proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1)
t_launch = time.perf_counter()
ready = json.loads(proc.stdout.readline())
t_ready = time.perf_counter() - t_launch
print(f"[冷启动] 进程启动到 ready: {t_ready*1000:.0f} ms  (import {ready['import_ms']} ms, init {ready['init_ms']} ms)")

rng = np.random.default_rng(0)
# 用一张带肤色区域的合成图，比纯噪声更接近真实负载
frame = np.full((480, 640, 3), 200, dtype=np.uint8)
frame[120:400, 220:420] = (180, 150, 120)
b64 = base64.b64encode(frame.tobytes()).decode()

lat = []
for _ in range(30):
    t = time.perf_counter()
    proc.stdin.write(json.dumps({"frame_b64": b64, "w": 640, "h": 480}) + "\n")
    proc.stdin.flush()
    resp = json.loads(proc.stdout.readline())
    lat.append((time.perf_counter() - t) * 1000)
    if "error" in resp:
        print("ERROR:", resp["error"])
        break

lat = np.array(lat[5:])  # 丢掉前 5 帧预热
print(f"[端到端] 640x480 中位 {np.median(lat):.1f} ms | p95 {np.percentile(lat,95):.1f} ms | 纯推理 {resp.get('ms')} ms")
print(f"[帧率上限] {1000/np.median(lat):.1f} fps")

proc.stdin.write("quit\n")
proc.stdin.flush()
proc.wait(timeout=5)
