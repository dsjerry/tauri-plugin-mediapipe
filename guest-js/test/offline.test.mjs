import test from "node:test";
import assert from "node:assert/strict";

import { TASK_ADAPTERS } from "../dist/adapters.js";
import {
  createEntry,
  forgetModelBytes,
  resetEngineState,
} from "../dist/engine.js";
import {
  dispose,
  importModel,
  init,
} from "../dist/index.js";

function assertCode(promise, code) {
  return assert.rejects(promise, (err) => {
    assert.equal(err.code, code);
    return true;
  });
}

/** Installs a minimal fake Tauri IPC bridge on `globalThis.window`. */
function installIpc(handlers = {}) {
  const calls = [];
  const invoke = async (cmd, args = {}) => {
    calls.push({ cmd, args });
    if (handlers[cmd]) return handlers[cmd](args);
    switch (cmd) {
      case "plugin:mediapipe|init":
        return { version: "test", modelsDir: "/tmp/mediapipe/models", cached: [], models: [] };
      case "plugin:mediapipe|read_model":
        return new Uint8Array([1, 2, 3]).buffer;
      case "plugin:mediapipe|import_model":
        return { name: args.name, path: `/tmp/mediapipe/models/${args.name}`, size: 5 };
      default:
        throw new Error(`unexpected IPC command: ${cmd}`);
    }
  };
  globalThis.window = { __TAURI_INTERNALS__: { invoke } };
  return calls;
}

/** Replaces one adapter's create/createOptions hooks for engine tests. */
function withFakeAdapter(kind, overrides) {
  const original = TASK_ADAPTERS[kind];
  TASK_ADAPTERS[kind] = { ...original, ...overrides };
  return () => {
    TASK_ADAPTERS[kind] = original;
  };
}

function fakeTask() {
  return {
    detect() {
      return { landmarks: [] };
    },
    detectForVideo() {
      return { landmarks: [] };
    },
    recognize() {
      return { landmarks: [], gestures: [] };
    },
    recognizeForVideo() {
      return { landmarks: [], gestures: [] };
    },
    setOptions() {
      return Promise.resolve();
    },
    close() {},
  };
}

test("importModel validates its arguments before touching IPC or init state", async () => {
  resetEngineState();
  await assertCode(importModel("bogus", "/tmp/model.task"), "MP_UNKNOWN_MODEL");
  for (const bad of ["", "   ", null, undefined, 42, {}]) {
    await assertCode(importModel("hand_landmarker", bad), "MP_INVALID_ARGUMENT");
  }
  await assertCode(importModel("hand_landmarker", "/tmp/model.task"), "MP_NOT_INITIALIZED");
});

test("importModel invokes import_model with the exact arguments and returns ImportResult", async () => {
  resetEngineState();
  const calls = installIpc();
  try {
    await init({ wasmBasePath: "/fake/wasm" });
    const result = await importModel("face_detector", "/app/resources/blaze_face_short_range.tflite");
    assert.deepEqual(result, {
      name: "face_detector",
      path: "/tmp/mediapipe/models/face_detector",
      size: 5,
    });
    assert.deepEqual(
      calls.filter((call) => call.cmd === "plugin:mediapipe|import_model"),
      [
        {
          cmd: "plugin:mediapipe|import_model",
          args: { name: "face_detector", sourcePath: "/app/resources/blaze_face_short_range.tflite" },
        },
      ],
    );
  } finally {
    await dispose();
    delete globalThis.window;
    resetEngineState();
  }
});

test("importModel forgets cached model bytes so the next task reads the replaced file", async () => {
  resetEngineState();
  let readCount = 0;
  installIpc({
    "plugin:mediapipe|read_model": () => {
      readCount += 1;
      return new Uint8Array([1, 2, 3]).buffer;
    },
  });
  const restore = withFakeAdapter("hand_landmarker", {
    createOptions(bytes) {
      return { bytes };
    },
    create(_fileset, options) {
      return Promise.resolve({ ...fakeTask(), options });
    },
    warmup() {},
  });
  try {
    await init({ wasmBasePath: "/fake/wasm" });
    await createEntry("hand_landmarker", { warmup: false });
    assert.equal(readCount, 1);
    await createEntry("hand_landmarker", { warmup: false });
    assert.equal(readCount, 1, "second task reuses the in-memory byte cache");

    await importModel("hand_landmarker", "/app/resources/hand_landmarker.task");
    await createEntry("hand_landmarker", { warmup: false });
    assert.equal(readCount, 2, "importModel must invalidate the cached bytes");
  } finally {
    restore();
    await dispose();
    delete globalThis.window;
    resetEngineState();
  }
});

test("createEntry uses caller-supplied modelBytes without read_model IPC or caching", async () => {
  resetEngineState();
  const calls = installIpc();
  const bytes = new Uint8Array([9, 8, 7]);
  const seen = [];
  const task = fakeTask();
  const restore = withFakeAdapter("hand_landmarker", {
    createOptions(modelBytes, config) {
      seen.push({ modelBytes, config });
      return { modelBytes, config };
    },
    create(_fileset, options) {
      return Promise.resolve({ ...task, options });
    },
    warmup() {},
  });
  try {
    await init({ wasmBasePath: "/fake/wasm" });
    calls.length = 0;

    const first = await createEntry("hand_landmarker", { modelBytes: bytes, warmup: false });
    assert.equal(first.entry.task.options.modelBytes, bytes);
    assert.deepEqual(seen[0].modelBytes, bytes);
    assert.equal(
      calls.some((call) => call.cmd === "plugin:mediapipe|read_model"),
      false,
      "modelBytes must skip read_model IPC",
    );

    // cacheModelBytes is ignored when modelBytes is given, and forgetModelBytes
    // does not affect later caller-supplied bytes.
    forgetModelBytes("hand_landmarker");
    const second = await createEntry("hand_landmarker", {
      modelBytes: bytes,
      cacheModelBytes: true,
      warmup: false,
    });
    assert.equal(second.entry.task.options.modelBytes, bytes);
    assert.equal(calls.some((call) => call.cmd === "plugin:mediapipe|read_model"), false);

    // The modelBytes call must not have populated the model-byte cache: a
    // normal task still performs one IPC read (and caches it afterwards).
    const normal = await createEntry("hand_landmarker", { warmup: false });
    assert.equal(
      calls.filter((call) => call.cmd === "plugin:mediapipe|read_model").length,
      1,
    );
    assert.notEqual(normal.entry.task.options.modelBytes, bytes);
    await createEntry("hand_landmarker", { warmup: false });
    assert.equal(
      calls.filter((call) => call.cmd === "plugin:mediapipe|read_model").length,
      1,
      "normal cache still works after modelBytes tasks",
    );
  } finally {
    restore();
    await dispose();
    delete globalThis.window;
    resetEngineState();
  }
});
