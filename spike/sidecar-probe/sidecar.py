#!/usr/bin/env python3
"""
B 路径探测：sidecar 推理进程。
协议：stdin 每行一个 JSON {"frame_b64": str, "w": int, "h": int}
      stdout 每行一个 JSON {"hands": int, "gestures": [...], "ms": float}
启动时把 {"ready": true, "init_ms": ...} 写到 stdout。
"""
import base64
import json
import sys
import time
import types

# mediapipe.tasks.python.vision 在 import 时会经 drawing_utils 拉 matplotlib.pyplot；
# 冻结环境下 pyplot 的字体缓存落在每次新建的临时目录，导致每次启动重建缓存（实测 ~7s）。
# sidecar 不需要绘图，用空壳替掉，同时从包里排除 matplotlib 以缩小体积。
_mpl = types.ModuleType("matplotlib")
_mpl_cm = types.ModuleType("matplotlib.cm")
_mpl_plt = types.ModuleType("matplotlib.pyplot")
sys.modules.setdefault("matplotlib", _mpl)
sys.modules.setdefault("matplotlib.cm", _mpl_cm)
sys.modules.setdefault("matplotlib.pyplot", _mpl_plt)

t0 = time.perf_counter()
import mediapipe as mp
from mediapipe.tasks import python as mpp
from mediapipe.tasks.python import vision
import numpy as np

MODEL_DIR = sys.argv[1] if len(sys.argv) > 1 else "."

# 延迟到真正需要时再初始化，先量 import 耗时
import_ms = (time.perf_counter() - t0) * 1000

t1 = time.perf_counter()
base = mpp.BaseOptions(model_asset_path=f"{MODEL_DIR}/gesture_recognizer.task")
opts = vision.GestureRecognizerOptions(
    base_options=base, running_mode=vision.RunningMode.IMAGE, num_hands=1
)
rec = vision.GestureRecognizer.create_from_options(opts)
hand_base = mpp.BaseOptions(model_asset_path=f"{MODEL_DIR}/hand_landmarker.task")
hand_opts = vision.HandLandmarkerOptions(
    base_options=hand_base, running_mode=vision.RunningMode.IMAGE, num_hands=1
)
hand = vision.HandLandmarker.create_from_options(hand_opts)
init_ms = (time.perf_counter() - t1) * 1000

sys.stdout.write(json.dumps({"ready": True, "import_ms": round(import_ms, 1), "init_ms": round(init_ms, 1)}) + "\n")
sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    if line == "quit":
        break
    try:
        req = json.loads(line)
        buf = np.frombuffer(base64.b64decode(req["frame_b64"]), dtype=np.uint8)
        img = buf.reshape(req["h"], req["w"], 3)[:, :, ::-1]  # RGB -> BGR for mp.Image
        mp_img = mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(img))
        t = time.perf_counter()
        g = rec.recognize(mp_img)
        ms = (time.perf_counter() - t) * 1000
        out = {
            "hands": len(g.hand_landmarks),
            "gestures": [gg.category_name for gg in (g.gestures[0] if g.gestures else [])],
            "ms": round(ms, 2),
        }
        sys.stdout.write(json.dumps(out) + "\n")
        sys.stdout.flush()
    except Exception as e:  # noqa: BLE001
        sys.stdout.write(json.dumps({"error": str(e)}) + "\n")
        sys.stdout.flush()
