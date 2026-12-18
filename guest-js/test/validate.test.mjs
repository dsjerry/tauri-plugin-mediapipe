import test from "node:test";
import assert from "node:assert/strict";

import { ErrorCodes } from "../dist/errors.js";
import {
  MAX_NUM_HANDS,
  MODEL_NAMES,
  assertModelName,
  assertOnResult,
  checkUnitInterval,
  normalizeCreateTaskOptions,
  normalizeDelegate,
  normalizeNumHands,
  normalizeStartStreamOptions,
} from "../dist/validate.js";

function assertCode(fn, code) {
  assert.throws(fn, (err) => {
    assert.equal(err.code, code);
    return true;
  });
}

test("assertModelName accepts known models and rejects everything else", () => {
  for (const name of MODEL_NAMES) assert.doesNotThrow(() => assertModelName(name));
  for (const bad of ["face_detector", "", null, undefined, 42, {}]) {
    assertCode(() => assertModelName(bad), ErrorCodes.UNKNOWN_MODEL);
  }
});

test("normalizeCreateTaskOptions treats null/undefined as defaults and accepts booleans", () => {
  assert.deepEqual(normalizeCreateTaskOptions(undefined), {});
  assert.deepEqual(normalizeCreateTaskOptions(null), {});
  assert.deepEqual(normalizeCreateTaskOptions({ warmup: false, cacheModelBytes: true }), {
    warmup: false,
    cacheModelBytes: true,
  });
});

test("normalizeCreateTaskOptions rejects non-objects and non-boolean flags", () => {
  for (const bad of ["nope", 42, true, []]) {
    assertCode(() => normalizeCreateTaskOptions(bad), ErrorCodes.INVALID_ARGUMENT);
  }
  assertCode(() => normalizeCreateTaskOptions({ warmup: "false" }), ErrorCodes.INVALID_ARGUMENT);
  assertCode(() => normalizeCreateTaskOptions({ cacheModelBytes: 0 }), ErrorCodes.INVALID_ARGUMENT);
});

test("normalizeNumHands applies model defaults and caps at 8", () => {
  assert.equal(normalizeNumHands(undefined, "gesture_recognizer"), 1);
  assert.equal(normalizeNumHands(undefined, "hand_landmarker"), 2);
  assert.equal(normalizeNumHands(1, "hand_landmarker"), 1);
  assert.equal(normalizeNumHands(MAX_NUM_HANDS, "hand_landmarker"), MAX_NUM_HANDS);
  assert.equal(MAX_NUM_HANDS, 8);
  for (const bad of [0, -1, 1.5, 9, "2", null, NaN]) {
    assertCode(() => normalizeNumHands(bad, "hand_landmarker"), ErrorCodes.INVALID_ARGUMENT);
  }
});

test("normalizeDelegate defaults to GPU and rejects unknown delegates", () => {
  assert.equal(normalizeDelegate(undefined), "GPU");
  assert.equal(normalizeDelegate("GPU"), "GPU");
  assert.equal(normalizeDelegate("CPU"), "CPU");
  for (const bad of ["gpu", "", 1, null]) {
    assertCode(() => normalizeDelegate(bad), ErrorCodes.INVALID_ARGUMENT);
  }
});

test("checkUnitInterval only accepts finite numbers in [0, 1]", () => {
  assert.doesNotThrow(() => checkUnitInterval("min", undefined));
  assert.doesNotThrow(() => checkUnitInterval("min", 0));
  assert.doesNotThrow(() => checkUnitInterval("min", 0.5));
  assert.doesNotThrow(() => checkUnitInterval("min", 1));
  for (const bad of [-0.1, 1.1, NaN, Infinity, "0.5", null]) {
    assertCode(() => checkUnitInterval("min", bad), ErrorCodes.INVALID_ARGUMENT);
  }
});

test("assertOnResult requires a function", () => {
  assert.doesNotThrow(() => assertOnResult(() => {}));
  for (const bad of [undefined, null, "cb", {}]) {
    assertCode(() => assertOnResult(bad), ErrorCodes.INVALID_ARGUMENT);
  }
});

test("normalizeStartStreamOptions accepts documented options", () => {
  assert.deepEqual(normalizeStartStreamOptions(undefined), {});
  const controller = new AbortController();
  const opts = { maxFps: 30, signal: controller.signal, onError: () => {} };
  assert.equal(normalizeStartStreamOptions(opts), opts);
});

test("normalizeStartStreamOptions rejects invalid objects, maxFps, onError and signal", () => {
  for (const bad of [null, "opts", 7, []]) {
    assertCode(() => normalizeStartStreamOptions(bad), ErrorCodes.INVALID_ARGUMENT);
  }
  for (const bad of [0, -1, NaN, Infinity, "30"]) {
    assertCode(() => normalizeStartStreamOptions({ maxFps: bad }), ErrorCodes.INVALID_ARGUMENT);
  }
  assertCode(() => normalizeStartStreamOptions({ onError: "nope" }), ErrorCodes.INVALID_ARGUMENT);
  for (const bad of [null, {}, { aborted: true }]) {
    assertCode(() => normalizeStartStreamOptions({ signal: bad }), ErrorCodes.INVALID_ARGUMENT);
  }
});
