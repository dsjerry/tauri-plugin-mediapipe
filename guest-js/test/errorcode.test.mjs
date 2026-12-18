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

test("the runtime exports are the 15 frozen functions plus ErrorCodes and MediaPipeError", () => {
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
    "processFrame",
    "removeModel",
    "startStream",
    "stopStream",
    "toMediaPipeError",
  ]);
});

test("isInitialized is false and initInfo is empty before init / after dispose", async () => {
  assert.equal(api.isInitialized(), false);
  assert.deepEqual(api.initInfo(), { version: "", modelsDir: "", cached: [], models: [] });
  await api.dispose();
  assert.equal(api.isInitialized(), false);
  assert.deepEqual(api.initInfo(), { version: "", modelsDir: "", cached: [], models: [] });
});

test("processFrame and startStream reject with MP_NOT_INITIALIZED before init", async () => {
  await assert.rejects(api.processFrame("missing", {}), { code: "MP_NOT_INITIALIZED" });
  await assert.rejects(api.startStream("missing", {}, () => {}), { code: "MP_NOT_INITIALIZED" });
});

test("createTask validates its arguments before initialization", async () => {
  await assert.rejects(api.createTask("hand_landmarker", 42), { code: "MP_INVALID_ARGUMENT" });
  await assert.rejects(api.createTask("hand_landmarker", { warmup: "false" }), { code: "MP_INVALID_ARGUMENT" });
  await assert.rejects(api.createTask("bogus", {}), { code: "MP_UNKNOWN_MODEL" });
  await assert.rejects(api.createTask("hand_landmarker", {}), { code: "MP_NOT_INITIALIZED" });
});
