import test from "node:test";
import assert from "node:assert/strict";

import { ErrorCodes, MediaPipeError, toMediaPipeError } from "../dist/errors.js";

test("error codes are stable and MP_-prefixed", () => {
  for (const code of Object.values(ErrorCodes)) {
    assert.match(code, /^MP_[A-Z_]+$/);
  }
  assert.equal(ErrorCodes.STREAM_RUNNING, "MP_STREAM_RUNNING");
  assert.equal(ErrorCodes.INVALID_ARGUMENT, "MP_INVALID_ARGUMENT");
});

test("MediaPipeError carries the code and a prefixed message", () => {
  const err = new MediaPipeError(ErrorCodes.MODEL_MISSING, "hand_landmarker is not cached");
  assert.ok(err instanceof Error);
  assert.equal(err.name, "MediaPipeError");
  assert.equal(err.code, "MP_MODEL_MISSING");
  assert.equal(err.message, "MP_MODEL_MISSING: hand_landmarker is not cached");
});

test("toMediaPipeError passes MediaPipeError instances through", () => {
  const err = new MediaPipeError(ErrorCodes.TASK_CLOSED, "gone");
  assert.equal(toMediaPipeError(err), err);
});

test("toMediaPipeError keeps a structured { code, message } rejection", () => {
  const err = toMediaPipeError({ code: "MP_MODEL_CORRUPT", message: "sha256 mismatch" });
  assert.equal(err.code, "MP_MODEL_CORRUPT");
  assert.equal(err.message, "MP_MODEL_CORRUPT: sha256 mismatch");
});

test("toMediaPipeError parses a code out of a plain string", () => {
  const err = toMediaPipeError("Error: MP_TASK_NOT_FOUND: task x does not exist");
  assert.equal(err.code, "MP_TASK_NOT_FOUND");
});

test("toMediaPipeError maps Tauri permission failures", () => {
  const err = toMediaPipeError("plugin mediapipe.download_model not allowed. Permissions associated with this command: ...");
  assert.equal(err.code, ErrorCodes.PERMISSION_DENIED);
});

test("toMediaPipeError falls back to MP_UNKNOWN", () => {
  const err = toMediaPipeError(new TypeError("boom"));
  assert.equal(err.code, ErrorCodes.UNKNOWN);
  assert.match(err.message, /boom/);
});
