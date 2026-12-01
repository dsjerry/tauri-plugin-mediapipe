import sys, time, types
# 用空壳替掉 matplotlib，验证慢的到底是不是它
stub = types.ModuleType("matplotlib"); stub.pyplot = types.ModuleType("matplotlib.pyplot"); stub.pyplot.subplot = lambda *a, **k: None
sys.modules["matplotlib"] = stub; sys.modules["matplotlib.pyplot"] = stub.pyplot
t=time.perf_counter()
import mediapipe as mp
from mediapipe.tasks.python import vision
print(f"import mediapipe.vision (无 matplotlib): {time.perf_counter()-t:.2f}s")
