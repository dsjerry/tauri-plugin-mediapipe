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

test("MediaPipeError does not duplicate an already-prefixed message", () => {
  const err = new MediaPipeError(ErrorCodes.MODEL_MISSING, "MP_MODEL_MISSING: already prefixed");
  assert.equal(err.message, "MP_MODEL_MISSING: already prefixed");
});

test("MediaPipeError keeps an optional cause and omits it when not provided", () => {
  const cause = new Error("ipc failed");
  const withCause = new MediaPipeError(ErrorCodes.IO, "disk full", cause);
  assert.equal(withCause.cause, cause);
  assert.equal(withCause.message, "MP_IO: disk full");

  const plain = new MediaPipeError(ErrorCodes.IO, "disk full");
  assert.equal("cause" in plain, false);
});

test("toMediaPipeError passes MediaPipeError instances through", () => {
  const err = new MediaPipeError(ErrorCodes.TASK_CLOSED, "gone");
  assert.equal(toMediaPipeError(err), err);
});

test("toMediaPipeError keeps a structured { code, message } rejection", () => {
  const raw = { code: "MP_MODEL_CORRUPT", message: "sha256 mismatch" };
  const err = toMediaPipeError(raw);
  assert.equal(err.code, "MP_MODEL_CORRUPT");
  assert.equal(err.message, "MP_MODEL_CORRUPT: sha256 mismatch");
  assert.equal(err.cause, raw);
});

test("structured MP_* code wins and a repeated prefix is not duplicated", () => {
  const raw = { code: "MP_MODEL_CORRUPT", message: "MP_MODEL_CORRUPT: sha256 mismatch" };
  const err = toMediaPipeError(raw);
  assert.equal(err.code, "MP_MODEL_CORRUPT");
  assert.equal(err.message, "MP_MODEL_CORRUPT: sha256 mismatch");
});

test("toMediaPipeError parses a code out of a plain string", () => {
  const err = toMediaPipeError("Error: MP_TASK_NOT_FOUND: task x does not exist");
  assert.equal(err.code, "MP_TASK_NOT_FOUND");
  assert.equal(err.message, "MP_TASK_NOT_FOUND: task x does not exist");
});

test("an MP_* string mentioning permission is not misclassified as PERMISSION_DENIED", () => {
  const err = toMediaPipeError(
    "Error: MP_MODEL_MISSING: permission denied while reading the model cache",
  );
  assert.equal(err.code, ErrorCodes.MODEL_MISSING);
  assert.match(err.message, /permission denied/);
});

test("toMediaPipeError maps Tauri permission failures", () => {
  const text = "plugin mediapipe.download_model not allowed. Permissions associated with this command: ...";
  const err = toMediaPipeError(text);
  assert.equal(err.code, ErrorCodes.PERMISSION_DENIED);
  assert.equal(err.cause, text);
});

test("ordinary messages containing the word permission stay MP_UNKNOWN", () => {
  const err = toMediaPipeError("user permission was revoked for the camera");
  assert.equal(err.code, ErrorCodes.UNKNOWN);
  assert.match(err.message, /permission was revoked/);
});

test("a plain MP_* string maps to its code even without a Tauri wrapper", () => {
  const err = toMediaPipeError("MP_MODEL_MISSING: hand_landmarker is not cached");
  assert.equal(err.code, ErrorCodes.MODEL_MISSING);
  assert.equal(err.message, "MP_MODEL_MISSING: hand_landmarker is not cached");
});

test("toMediaPipeError falls back to MP_UNKNOWN and preserves the cause", () => {
  const original = new TypeError("boom");
  const err = toMediaPipeError(original);
  assert.equal(err.code, ErrorCodes.UNKNOWN);
  assert.match(err.message, /boom/);
  assert.equal(err.cause, original);
});
