import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import * as api from "../dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * The error-code union must be reachable from the package root. Types do not
 * exist at runtime, so the check reads the generated declaration file — the
 * same `.d.ts` a consumer sees. The type-level counterpart lives in
 * `test/types/export-surface.ts` and is checked with `tsc --noEmit`.
 */
test("the package root re-exports the ErrorCode type", () => {
  const dts = readFileSync(join(here, "..", "dist", "index.d.ts"), "utf8");
  assert.match(
    dts,
    /export type \{[^}]*\bErrorCode\b[^}]*\}/,
    "dist/index.d.ts must re-export the ErrorCode type from the package root",
  );
});

test("the runtime exports are the 21 frozen functions plus ErrorCodes and MediaPipeError", () => {
  assert.deepEqual(Object.keys(api).sort(), [
    "ErrorCodes",
    "MediaPipeError",
    "closeTask",
    "createTask",
    "dispose",
    "downloadModel",
    "ensureModel",
    "importModel",
    "init",
    "initInfo",
    "isInitialized",
    "listModels",
    "pauseStream",
    "processFrame",
    "removeModel",
    "resumeStream",
    "setStreamSource",
    "startStream",
    "stopStream",
    "streamFrames",
    "streamStats",
    "toMediaPipeError",
    "updateTask",
  ]);
});

test("isInitialized is false and initInfo is empty before init / after dispose", async () => {
  assert.equal(api.isInitialized(), false);
  assert.deepEqual(api.initInfo(), { version: "", modelsDir: "", cached: [], models: [] });
  await api.dispose();
  assert.equal(api.isInitialized(), false);
  assert.deepEqual(api.initInfo(), { version: "", modelsDir: "", cached: [], models: [] });
});

test("processFrame, startStream, updateTask and streamFrames reject with MP_NOT_INITIALIZED before init", async () => {
  await assert.rejects(api.processFrame("missing", {}), { code: "MP_NOT_INITIALIZED" });
  await assert.rejects(api.startStream("missing", {}, () => {}), { code: "MP_NOT_INITIALIZED" });
  await assert.rejects(api.updateTask("missing", { numHands: 2 }), { code: "MP_NOT_INITIALIZED" });
  await assert.rejects(api.streamFrames("missing", {}).next(), { code: "MP_NOT_INITIALIZED" });
});

test("updateTask validates its options before initialization", async () => {
  for (const bad of [null, undefined, 42, "opts", []]) {
    await assert.rejects(api.updateTask("missing", bad), { code: "MP_INVALID_ARGUMENT" });
  }
  await assert.rejects(api.updateTask("missing", { numHands: 0 }), { code: "MP_INVALID_ARGUMENT" });
  await assert.rejects(api.updateTask("missing", { minHandDetectionConfidence: 2 }), {
    code: "MP_INVALID_ARGUMENT",
  });
  await assert.rejects(api.updateTask("missing", { delegate: "CPU" }), { code: "MP_INVALID_ARGUMENT" });
  await assert.rejects(api.updateTask("missing", { modelBytes: new Uint8Array([1]) }), {
    code: "MP_INVALID_ARGUMENT",
  });
});

test("stream controls report no stream without throwing before init", () => {
  assert.equal(api.pauseStream("missing"), false);
  assert.equal(api.resumeStream("missing"), false);
  assert.equal(api.streamStats("missing"), null);
  assert.equal(api.setStreamSource("missing", {}), false);
});

test("streamFrames ends normally for a pre-aborted signal without starting", async () => {
  const it = api.streamFrames("missing", {}, { signal: AbortSignal.abort() });
  assert.deepEqual(await it.next(), { done: true, value: undefined });
  assert.deepEqual(await it.next(), { done: true, value: undefined });
});

test("createTask validates its arguments before initialization", async () => {
  await assert.rejects(api.createTask("hand_landmarker", 42), { code: "MP_INVALID_ARGUMENT" });
  await assert.rejects(api.createTask("hand_landmarker", { warmup: "false" }), { code: "MP_INVALID_ARGUMENT" });
  await assert.rejects(api.createTask("bogus", {}), { code: "MP_UNKNOWN_MODEL" });
  await assert.rejects(api.createTask("hand_landmarker", {}), { code: "MP_NOT_INITIALIZED" });
});
