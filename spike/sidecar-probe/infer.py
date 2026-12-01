"""
B 路径探测：Python sidecar 推理进程
协议：stdin 每行一个 JSON {"id":int,"frame_b64":str,"w":int,"h":int}
      stdout 每行一个 JSON {"id":int,"ok":bool,"hands":[...],"ms":float}
帧格式：RGB888 紧密排列，base64 编码。
"""
import sys, json, time, base64
import numpy as np
import mediapipe as mp
from mediapipe.tasks import python as mp_python
from mediapipe.tasks.python import vision

MODEL = sys.argv[1] if len(sys.argv) > 1 else "gesture_recognizer.task"
MODE = sys.argv[2] if len(sys.argv) > 2 else "gesture"

BaseOptions = mp_python.BaseOptions
_t0 = time.time()
if MODE == "gesture":
    task = vision.GestureRecognizer.create_from_options(
        BaseOptions(model_asset_path=MODEL),
        vision.GestureRecognizerOptions(num_hands=1, min_hand_detection_confidence=0.5),
    )
else:
    task = vision.HandLandmarker.create_from_options(
        BaseOptions(model_asset_path=MODEL),
        vision.HandLandmarkerOptions(num_hands=1, min_hand_detection_confidence=0.5),
    )
# 就绪信号：父进程收到后才开始推帧
sys.stdout.write(json.dumps({"ready": True, "init_ms": round((time.time() - _t0) * 1000, 1)}) + "\n")
sys.stdout.flush()

mp_image = mp.Image
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        req = json.loads(line)
    except Exception as e:
        sys.stdout.write(json.dumps({"id": -1, "ok": False, "error": f"bad_json:{e}"}) + "\n")
        sys.stdout.flush()
        continue
    rid = req.get("id", -1)
    try:
        t = time.time()
        buf = base64.b64decode(req["frame_b64"])
        arr = np.frombuffer(buf, dtype=np.uint8).reshape(req["h"], req["w"], 3)
        img = mp_image(image_format=mp.ImageFormat.SRGB, data=arr)
        hands = []
        if MODE == "gesture":
            res = task.recognize(img)
            for g in res.gestures:
                cats = [c.category_name for c in g]
                scores = [round(c.score, 3) for c in g]
                hands.append({"gestures": cats, "scores": scores})
            for h in res.handedness:
                hands.append({"handedness": [c.category_name for c in h]})
            for lm in res.hand_landmarks:
                hands.append({"landmarks": [[round(p.x, 4), round(p.y, 4), round(p.z, 4)] for p in lm]})
        else:
            res = task.detect(img)
            for h in res.handedness:
                hands.append({"handedness": [c.category_name for c in h], "score": round(h[0].score, 3)})
            for lm in res.hand_landmarks:
                hands.append({"landmarks": [[round(p.x, 4), round(p.y, 4), round(p.z, 4)] for p in lm]})
        ms = round((time.time() - t) * 1000, 2)
        sys.stdout.write(json.dumps({"id": rid, "ok": True, "hands": hands, "ms": ms}) + "\n")
    except Exception as e:
        sys.stdout.write(json.dumps({"id": rid, "ok": False, "error": str(e)}) + "\n")
    sys.stdout.flush()
