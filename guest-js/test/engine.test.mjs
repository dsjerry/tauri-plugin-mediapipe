import test from "node:test";
import assert from "node:assert/strict";

import { createSerialQueue } from "../dist/lifecycle.js";
import {
  closeEntry,
  createEntry,
  detectOnce,
  detectVideo,
  downloadModelNow,
  ensureModelLocal,
  getEntry,
  initInfo,
  isInitialized,
  prepareStream,
  readModelBytes,
  removeModelNow,
  resetEngineState,
  updateEntry,
} from "../dist/engine.js";

function assertCode(promise, code) {
  return assert.rejects(promise, (err) => {
    assert.equal(err.code, code);
    return true;
  });
}

function fakeEntry(overrides = {}) {
  const calls = { detect: [], recognize: [], video: [], recognizeVideo: [], setOptions: [], close: 0 };
  const task = {
    detect(frame) {
      calls.detect.push(frame);
      return { landmarks: [] };
    },
    recognize(frame) {
      calls.recognize.push(frame);
      return { landmarks: [], gestures: [] };
    },
    detectForVideo(frame, ts) {
      calls.video.push(ts);
      return { landmarks: [[{ x: 0.1, y: 0.2, z: 0.3 }]], handedness: [[{ categoryName: "Left", score: 1 }]] };
    },
    recognizeForVideo(frame, ts) {
      calls.recognizeVideo.push(ts);
      return { landmarks: [], gestures: [] };
    },
    setOptions(options) {
      calls.setOptions.push(options);
      return Promise.resolve();
    },
    close() {
      calls.close++;
    },
  };
  const entry = {
    id: "fake-entry",
    kind: "hand_landmarker",
    task,
    mode: "IMAGE",
    config: { delegate: "CPU", numHands: 1 },
    closed: false,
    lastTs: 0,
    queue: createSerialQueue(),
    closePromise: null,
    ...overrides,
  };
  return { entry, calls };
}

function makeEntry(kind, task, overrides = {}) {
  return {
    id: `${kind}-fake`,
    kind,
    task,
    mode: "IMAGE",
    config: { delegate: "CPU", numHands: 0 },
    closed: false,
    lastTs: 0,
    queue: createSerialQueue(),
    closePromise: null,
    ...overrides,
  };
}

function fakeTask(handlers = {}) {
  const calls = { detect: [], detectForVideo: [], recognize: [], recognizeForVideo: [], setOptions: [] };
  const task = {
    detect(frame) {
      calls.detect.push(frame);
      return handlers.detect ? handlers.detect(frame) : { landmarks: [] };
    },
    detectForVideo(frame, ts) {
      calls.detectForVideo.push(ts);
      return handlers.detectForVideo ? handlers.detectForVideo(frame, ts) : { landmarks: [] };
    },
    recognize(frame) {
      calls.recognize.push(frame);
      return handlers.recognize ? handlers.recognize(frame) : { landmarks: [], gestures: [] };
    },
    recognizeForVideo(frame, ts) {
      calls.recognizeForVideo.push(ts);
      return handlers.recognizeForVideo
        ? handlers.recognizeForVideo(frame, ts)
        : { landmarks: [], gestures: [] };
    },
    setOptions(options) {
      calls.setOptions.push(options);
      return Promise.resolve();
    },
    close() {},
  };
  return { task, calls };
}

test("engine entry points reject unknown model names before touching IPC", async () => {
  await assertCode(ensureModelLocal("bogus"), "MP_UNKNOWN_MODEL");
  await assertCode(downloadModelNow("bogus"), "MP_UNKNOWN_MODEL");
  await assertCode(removeModelNow("bogus"), "MP_UNKNOWN_MODEL");
  await assertCode(readModelBytes("bogus"), "MP_UNKNOWN_MODEL");
  await assertCode(createEntry("bogus", {}), "MP_UNKNOWN_MODEL");
});

test("createEntry validates options before requiring initialization", async () => {
  await assertCode(createEntry("hand_landmarker", 42), "MP_INVALID_ARGUMENT");
  await assertCode(createEntry("hand_landmarker", "nope"), "MP_INVALID_ARGUMENT");
  await assertCode(createEntry("hand_landmarker", { warmup: "false" }), "MP_INVALID_ARGUMENT");
  await assertCode(createEntry("hand_landmarker", { cacheModelBytes: 1 }), "MP_INVALID_ARGUMENT");
  await assertCode(createEntry("hand_landmarker", { numHands: 9 }), "MP_INVALID_ARGUMENT");
  await assertCode(createEntry("hand_landmarker", { delegate: "NPU" }), "MP_INVALID_ARGUMENT");
  await assertCode(createEntry("hand_landmarker", {}), "MP_NOT_INITIALIZED");
});

test("detectOnce runs synchronously when the task is already in IMAGE mode", async () => {
  const { entry, calls } = fakeEntry({ id: "detect-fast", mode: "IMAGE" });
  const pending = detectOnce(entry, "frame");
  assert.equal(calls.detect.length, 1, "WASM should be called before any await");
  assert.deepEqual(await pending, { hands: [] });
});

test("detectOnce waits for an in-flight updateEntry before running on an IMAGE task", async () => {
  const { entry, calls } = fakeEntry({ id: "detect-busy", mode: "IMAGE" });
  let releaseSetOptions;
  const setOptionsGate = new Promise((resolve) => {
    releaseSetOptions = resolve;
  });
  entry.task.setOptions = (options) => {
    calls.setOptions.push(options);
    return setOptionsGate;
  };

  const updating = updateEntry(entry, { numHands: 2 });
  assert.equal(entry.queue.busy, true, "updateEntry marks the queue busy while setOptions is pending");
  const detecting = detectOnce(entry, "frame");
  assert.equal(calls.detect.length, 0, "detectOnce must not bypass a queued/running update");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls.detect.length, 0, "still waiting while setOptions is unresolved");

  releaseSetOptions();
  await updating;
  assert.deepEqual(await detecting, { hands: [] });
  assert.deepEqual(calls.setOptions, [{ numHands: 2 }]);
  assert.deepEqual(calls.detect, ["frame"]);
  assert.equal(entry.config.numHands, 2);
  assert.equal(entry.mode, "IMAGE");
  assert.equal(entry.queue.busy, false);
});

test("detectOnce queued behind a pending mode switch still switches back to IMAGE", async () => {
  const { entry, calls } = fakeEntry({ id: "detect-mode-race", mode: "IMAGE" });
  let releaseSetOptions;
  const setOptionsGate = new Promise((resolve) => {
    releaseSetOptions = resolve;
  });
  entry.task.setOptions = (options) => {
    calls.setOptions.push(options);
    if (options.runningMode === "VIDEO") return setOptionsGate;
    return Promise.resolve();
  };

  const preparing = prepareStream(entry);
  await Promise.resolve();
  assert.equal(entry.queue.busy, true);
  const detecting = detectOnce(entry, "frame");
  assert.equal(entry.mode, "IMAGE", "mode flips only after setRunningMode resolves");
  assert.equal(calls.detect.length, 0);

  releaseSetOptions();
  await preparing;
  assert.equal(entry.mode, "VIDEO");
  assert.deepEqual(await detecting, { hands: [] });
  assert.deepEqual(calls.setOptions, [{ runningMode: "VIDEO" }, { runningMode: "IMAGE" }]);
  assert.equal(entry.mode, "IMAGE");
  assert.deepEqual(calls.detect, ["frame"]);
});

test("detectOnce re-checks closed after waiting for a queued update", async () => {
  const { entry, calls } = fakeEntry({ id: "detect-wait-close", mode: "IMAGE" });
  let releaseSetOptions;
  const setOptionsGate = new Promise((resolve) => {
    releaseSetOptions = resolve;
  });
  entry.task.setOptions = () => setOptionsGate;

  const updating = updateEntry(entry, { numHands: 2 });
  const detecting = detectOnce(entry, "frame");
  entry.closed = true;
  entry.mode = "CLOSED";
  releaseSetOptions();
  await assertCode(updating, "MP_TASK_CLOSED");
  await assertCode(detecting, "MP_TASK_CLOSED");
  assert.equal(calls.detect.length, 0);
});

test("detectOnce switches a VIDEO task to IMAGE mode through the serial queue", async () => {
  const { entry, calls } = fakeEntry({ id: "detect-switch", mode: "VIDEO" });
  const result = await detectOnce(entry, "frame");
  assert.deepEqual(calls.setOptions, [{ runningMode: "IMAGE" }]);
  assert.equal(entry.mode, "IMAGE");
  assert.deepEqual(calls.detect, ["frame"]);
  assert.deepEqual(result, { hands: [] });
});

test("detectOnce re-checks closed after awaiting setOptions", async () => {
  const { entry, calls } = fakeEntry({ id: "detect-race", mode: "VIDEO" });
  entry.task.setOptions = async () => {
    entry.closed = true;
    entry.mode = "CLOSED";
  };
  await assertCode(detectOnce(entry, "frame"), "MP_TASK_CLOSED");
  assert.equal(calls.detect.length, 0);
  assert.equal(entry.mode, "CLOSED");
});

test("detectOnce rejects a closed task with MP_TASK_CLOSED", async () => {
  const { entry, calls } = fakeEntry({ id: "detect-closed", closed: true, mode: "CLOSED" });
  await assertCode(detectOnce(entry, "frame"), "MP_TASK_CLOSED");
  assert.equal(calls.detect.length, 0);
});

test("detectVideo timestamps stay monotonic across calls and stream restarts", () => {
  const { entry, calls } = fakeEntry({ id: "ts-task", mode: "VIDEO" });
  detectVideo(entry, "f", 100);
  detectVideo(entry, "f", 50); // clock jumps back
  detectVideo(entry, "f", 100); // stop + immediate restart at same wall time
  assert.deepEqual(calls.video, [100, 101, 102]);
  assert.equal(entry.lastTs, 102);
});

test("detectVideo rejects closed tasks and non-VIDEO mode with the documented codes", () => {
  const closed = fakeEntry({ id: "video-closed", closed: true, mode: "CLOSED" });
  assert.throws(() => detectVideo(closed.entry, "f", 1), (err) => err.code === "MP_TASK_CLOSED");

  const image = fakeEntry({ id: "video-image", mode: "IMAGE" });
  assert.throws(() => detectVideo(image.entry, "f", 1), (err) => err.code === "MP_STREAM_NOT_RUNNING");
});

test("closeEntry serializes task.close behind an in-flight mode switch", async () => {
  const { entry, calls } = fakeEntry({ id: "close-race", mode: "VIDEO" });
  let signalSetOptions;
  const setOptionsCalled = new Promise((resolve) => {
    signalSetOptions = resolve;
  });
  let releaseSetOptions;
  entry.task.setOptions = () => {
    signalSetOptions();
    return new Promise((resolve) => {
      releaseSetOptions = resolve;
    });
  };

  const pendingDetect = detectOnce(entry, "frame");
  await setOptionsCalled;
  const closing = closeEntry(entry);
  assert.equal(entry.closed, true);
  assert.equal(entry.mode, "CLOSED");
  assert.equal(calls.close, 0, "task.close must wait for the in-flight setOptions");

  releaseSetOptions();
  await assertCode(pendingDetect, "MP_TASK_CLOSED");
  await closing;
  assert.equal(calls.close, 1);
  assert.equal(calls.detect.length, 0);
});

test("detectOnce dispatches pose tasks to the PoseLandmarker adapter and maps the result", async () => {
  const { task, calls } = fakeTask({
    detect: () => ({
      landmarks: [[{ x: 0.1, y: 0.2, z: 0.3, visibility: 0.95, presence: 0.8 }]],
      worldLandmarks: [[{ x: 0.4, y: 0.5, z: 0.6 }]],
    }),
  });
  const entry = makeEntry("pose_landmarker", task);
  const result = await detectOnce(entry, "pose-frame");
  assert.deepEqual(calls.detect, ["pose-frame"]);
  assert.deepEqual(result, {
    poses: [
      {
        landmarks: [{ x: 0.1, y: 0.2, z: 0.3, visibility: 0.95, presence: 0.8 }],
        worldLandmarks: [{ x: 0.4, y: 0.5, z: 0.6 }],
      },
    ],
  });
});

test("detectOnce dispatches face_detector tasks to the FaceDetector adapter", async () => {
  const { task, calls } = fakeTask({
    detect: () => ({
      detections: [
        {
          boundingBox: { originX: 1, originY: 2, width: 3, height: 4, angle: 0 },
          categories: [{ index: 0, categoryName: "face", score: 0.99 }],
          keypoints: [{ x: 0.1, y: 0.2 }],
        },
      ],
    }),
  });
  const entry = makeEntry("face_detector", task);
  const result = await detectOnce(entry, "face-frame");
  assert.deepEqual(calls.detect, ["face-frame"]);
  assert.deepEqual(result, {
    detections: [
      {
        boundingBox: { originX: 1, originY: 2, width: 3, height: 4, angle: 0 },
        categories: [{ index: 0, categoryName: "face", score: 0.99 }],
        keypoints: [{ x: 0.1, y: 0.2, z: 0 }],
      },
    ],
  });
});

test("detectOnce dispatches face_landmarker tasks to the FaceLandmarker adapter", async () => {
  const matrix = Array.from({ length: 16 }, (_, i) => i);
  const { task, calls } = fakeTask({
    detect: () => ({
      faceLandmarks: [[{ x: 0.1, y: 0.2, z: 0.3, visibility: 0.9 }]],
      faceBlendshapes: [
        { categories: [{ index: 0, categoryName: "jawOpen", score: 0.5 }] },
      ],
      facialTransformationMatrixes: [{ rows: 4, columns: 4, data: matrix }],
    }),
  });
  const entry = makeEntry("face_landmarker", task);
  const result = await detectOnce(entry, "face-landmark-frame");
  assert.deepEqual(calls.detect, ["face-landmark-frame"]);
  assert.deepEqual(result, {
    faces: [
      {
        landmarks: [{ x: 0.1, y: 0.2, z: 0.3, visibility: 0.9 }],
        blendshapes: [{ index: 0, categoryName: "jawOpen", score: 0.5 }],
        transformationMatrix: matrix,
      },
    ],
  });
});

test("detectVideo dispatches every task kind to its own adapter method", () => {
  const poseTask = fakeTask({
    detectForVideo: () => ({ landmarks: [[{ x: 0, y: 0, z: 0, visibility: 0.5 }]], worldLandmarks: [[]] }),
  });
  const poseResult = detectVideo(makeEntry("pose_landmarker", poseTask.task, { mode: "VIDEO" }), "f", 10);
  assert.deepEqual(poseResult, {
    poses: [{ landmarks: [{ x: 0, y: 0, z: 0, visibility: 0.5 }], worldLandmarks: [] }],
  });
  assert.deepEqual(poseTask.calls.detectForVideo, [10]);

  const detectorTask = fakeTask({ detectForVideo: () => ({ detections: [] }) });
  assert.deepEqual(
    detectVideo(makeEntry("face_detector", detectorTask.task, { mode: "VIDEO" }), "f", 11),
    { detections: [] },
  );
  assert.deepEqual(detectorTask.calls.detectForVideo, [11]);

  const faceTask = fakeTask({ detectForVideo: () => ({ faceLandmarks: [], faceBlendshapes: [], facialTransformationMatrixes: [] }) });
  assert.deepEqual(
    detectVideo(makeEntry("face_landmarker", faceTask.task, { mode: "VIDEO" }), "f", 12),
    { faces: [] },
  );
  assert.deepEqual(faceTask.calls.detectForVideo, [12]);

  const gestureTask = fakeTask({ recognizeForVideo: () => ({ landmarks: [], gestures: [] }) });
  assert.deepEqual(
    detectVideo(makeEntry("gesture_recognizer", gestureTask.task, { mode: "VIDEO" }), "f", 13),
    { hands: [], gestures: [] },
  );
  assert.deepEqual(gestureTask.calls.recognizeForVideo, [13]);
});

test("detectOnce switches a new-kind task from VIDEO to IMAGE through its adapter", async () => {
  const { task, calls } = fakeTask({ detect: () => ({ detections: [] }) });
  const entry = makeEntry("face_detector", task, { mode: "VIDEO" });
  assert.deepEqual(await detectOnce(entry, "frame"), { detections: [] });
  assert.deepEqual(calls.setOptions, [{ runningMode: "IMAGE" }]);
  assert.equal(entry.mode, "IMAGE");
});

test("unknown task kinds are still rejected explicitly by detectOnce/detectVideo", async () => {
  const { task } = fakeTask();
  const entry = makeEntry("object_detector", task);
  await assertCode(detectOnce(entry, "frame"), "MP_UNKNOWN_MODEL");
  assert.throws(
    () => detectVideo({ ...entry, mode: "VIDEO" }, "frame", 1),
    (err) => err.code === "MP_UNKNOWN_MODEL",
  );
});

test("closeEntry is idempotent and getEntry reports MP_TASK_CLOSED until engine reset", async () => {
  const { entry, calls } = fakeEntry({ id: "close-once" });
  const first = closeEntry(entry);
  const second = closeEntry(entry);
  assert.equal(first, second);
  await first;
  assert.equal(calls.close, 1);
  assert.throws(
    () => getEntry("close-once"),
    (err) => err.code === "MP_TASK_CLOSED",
  );

  resetEngineState();
  assert.equal(isInitialized(), false);
  assert.deepEqual(initInfo(), { version: "", modelsDir: "", cached: [], models: [] });
  assert.throws(
    () => getEntry("close-once"),
    (err) => err.code === "MP_TASK_NOT_FOUND",
  );
});

test("updateEntry maps face_detector options, calls setOptions and merges config on success", async () => {
  const { task, calls } = fakeTask();
  const entry = makeEntry("face_detector", task, {
    config: { delegate: "CPU", numHands: 0, minFaceDetectionConfidence: 0.5 },
  });
  await updateEntry(entry, {
    minFaceDetectionConfidence: 0.8,
    minFaceSuppressionThreshold: 0.2,
  });
  assert.deepEqual(calls.setOptions, [
    { minDetectionConfidence: 0.8, minSuppressionThreshold: 0.2 },
  ]);
  assert.deepEqual(entry.config, {
    delegate: "CPU",
    numHands: 0,
    minFaceDetectionConfidence: 0.8,
    minFaceSuppressionThreshold: 0.2,
  });
  for (const key of ["baseOptions", "modelAssetBuffer", "runningMode"]) {
    assert.equal(Object.hasOwn(calls.setOptions[0], key), false);
  }
});

test("updateEntry preserves IMAGE/VIDEO mode and rejects closed tasks with MP_TASK_CLOSED", async () => {
  const { task, calls } = fakeTask();
  const entry = makeEntry("hand_landmarker", task, { mode: "VIDEO" });
  await updateEntry(entry, { numHands: 3, minTrackingConfidence: 0.4 });
  assert.equal(entry.mode, "VIDEO");
  assert.deepEqual(calls.setOptions, [{ numHands: 3, minTrackingConfidence: 0.4 }]);
  assert.equal(entry.config.numHands, 3);
  assert.equal(entry.config.minTrackingConfidence, 0.4);

  const closed = makeEntry("hand_landmarker", fakeTask().task, { closed: true, mode: "CLOSED" });
  await assertCode(updateEntry(closed, { numHands: 2 }), "MP_TASK_CLOSED");
  const closedCalls = fakeTask();
  const closed2 = makeEntry("hand_landmarker", closedCalls.task, { closed: true, mode: "CLOSED" });
  await assertCode(updateEntry(closed2, { numHands: 2 }), "MP_TASK_CLOSED");
  assert.equal(closedCalls.calls.setOptions.length, 0);
});

test("updateEntry leaves config unchanged and normalizes errors when setOptions fails or closes mid-flight", async () => {
  const { task, calls } = fakeTask();
  const entry = makeEntry("hand_landmarker", task, {
    config: { delegate: "CPU", numHands: 1, minTrackingConfidence: 0.5 },
  });
  entry.task.setOptions = async (options) => {
    calls.setOptions.push(options);
    throw new Error("setOptions failed: MP_INVALID_ARGUMENT: bad threshold");
  };
  await assertCode(updateEntry(entry, { numHands: 4 }), "MP_INVALID_ARGUMENT");
  assert.deepEqual(entry.config, {
    delegate: "CPU",
    numHands: 1,
    minTrackingConfidence: 0.5,
  });

  const race = makeEntry("hand_landmarker", fakeTask().task, {
    config: { delegate: "CPU", numHands: 2 },
  });
  race.task.setOptions = async () => {
    race.closed = true;
    race.mode = "CLOSED";
  };
  await assertCode(updateEntry(race, { numHands: 5 }), "MP_TASK_CLOSED");
  assert.deepEqual(race.config, { delegate: "CPU", numHands: 2 });
});

test("updateEntry validates options before calling MediaPipe and ignores irrelevant fields", async () => {
  const { task, calls } = fakeTask();
  const entry = makeEntry("hand_landmarker", task, {
    config: { delegate: "CPU", numHands: 2 },
  });
  await assertCode(updateEntry(entry, { numHands: 0 }), "MP_INVALID_ARGUMENT");
  await assertCode(updateEntry(entry, { outputFaceBlendshapes: "yes" }), "MP_INVALID_ARGUMENT");
  await assertCode(updateEntry(entry, { delegate: "CPU" }), "MP_INVALID_ARGUMENT");
  assert.equal(calls.setOptions.length, 0);
  assert.deepEqual(entry.config, { delegate: "CPU", numHands: 2 });

  await updateEntry(entry, { numPoses: 3 }); // valid pose option, ignored on hand task
  assert.equal(calls.setOptions.length, 0);
  assert.deepEqual(entry.config, { delegate: "CPU", numHands: 2 });
});
