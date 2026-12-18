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
  readModelBytes,
  removeModelNow,
  resetEngineState,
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
    delegate: "CPU",
    numHands: 1,
    closed: false,
    lastTs: 0,
    queue: createSerialQueue(),
    closePromise: null,
    ...overrides,
  };
  return { entry, calls };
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
