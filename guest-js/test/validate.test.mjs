import test from "node:test";
import assert from "node:assert/strict";

import { ErrorCodes } from "../dist/errors.js";
import {
  MAX_NUM_FACES,
  MAX_NUM_HANDS,
  MAX_NUM_POSES,
  MODEL_NAMES,
  assertImportSourcePath,
  assertModelName,
  assertOnResult,
  checkBoolean,
  checkUnitInterval,
  normalizeBoolean,
  normalizeCount,
  normalizeCreateTaskOptions,
  normalizeDelegate,
  normalizeNumHands,
  normalizeStartStreamOptions,
  normalizeStreamFramesOptions,
  normalizeUpdateTaskOptions,
} from "../dist/validate.js";

function assertCode(fn, code) {
  assert.throws(fn, (err) => {
    assert.equal(err.code, code);
    return true;
  });
}

test("assertModelName accepts all five manifest models and rejects everything else", () => {
  assert.deepEqual([...MODEL_NAMES], [
    "hand_landmarker",
    "gesture_recognizer",
    "pose_landmarker",
    "face_detector",
    "face_landmarker",
  ]);
  for (const name of MODEL_NAMES) assert.doesNotThrow(() => assertModelName(name));
  for (const bad of ["object_detector", "", null, undefined, 42, {}]) {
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
  assertCode(() => normalizeCreateTaskOptions({ outputFaceBlendshapes: "true" }), ErrorCodes.INVALID_ARGUMENT);
  assertCode(
    () => normalizeCreateTaskOptions({ outputFacialTransformationMatrixes: 1 }),
    ErrorCodes.INVALID_ARGUMENT,
  );
});

test("normalizeCreateTaskOptions validates every documented count and threshold range", () => {
  assert.doesNotThrow(() =>
    normalizeCreateTaskOptions({
      numHands: 1,
      numPoses: 8,
      numFaces: 8,
      minHandDetectionConfidence: 0,
      minHandPresenceConfidence: 1,
      minPoseDetectionConfidence: 0.5,
      minPosePresenceConfidence: 0.5,
      minFaceDetectionConfidence: 0.5,
      minFacePresenceConfidence: 0.5,
      minFaceSuppressionThreshold: 0.3,
      minTrackingConfidence: 0.5,
      outputFaceBlendshapes: false,
      outputFacialTransformationMatrixes: false,
    }),
  );
  for (const bad of [0, 9, 1.5, "1", NaN]) {
    assertCode(() => normalizeCreateTaskOptions({ numHands: bad }), ErrorCodes.INVALID_ARGUMENT);
    assertCode(() => normalizeCreateTaskOptions({ numPoses: bad }), ErrorCodes.INVALID_ARGUMENT);
    assertCode(() => normalizeCreateTaskOptions({ numFaces: bad }), ErrorCodes.INVALID_ARGUMENT);
  }
  for (const field of [
    "minHandDetectionConfidence",
    "minHandPresenceConfidence",
    "minPoseDetectionConfidence",
    "minPosePresenceConfidence",
    "minFaceDetectionConfidence",
    "minFacePresenceConfidence",
    "minFaceSuppressionThreshold",
    "minTrackingConfidence",
  ]) {
    assertCode(() => normalizeCreateTaskOptions({ [field]: -0.1 }), ErrorCodes.INVALID_ARGUMENT);
    assertCode(() => normalizeCreateTaskOptions({ [field]: 1.1 }), ErrorCodes.INVALID_ARGUMENT);
  }
  assertCode(() => normalizeCreateTaskOptions({ delegate: "NPU" }), ErrorCodes.INVALID_ARGUMENT);
});

test("normalizeCreateTaskOptions validates modelBytes as a non-empty Uint8Array", () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const opts = { modelBytes: bytes, cacheModelBytes: false };
  assert.equal(normalizeCreateTaskOptions(opts), opts);
  assert.equal(normalizeCreateTaskOptions({ modelBytes: bytes }).modelBytes, bytes);
  for (const bad of [new Uint8Array(0), new ArrayBuffer(3), [1, 2, 3], "bytes", 42, null, {}]) {
    assertCode(() => normalizeCreateTaskOptions({ modelBytes: bad }), ErrorCodes.INVALID_ARGUMENT);
  }
});

test("assertImportSourcePath requires a non-empty string", () => {
  assert.doesNotThrow(() => assertImportSourcePath("/tmp/hand_landmarker.task"));
  for (const bad of ["", "   ", null, undefined, 42, {}, ["path"]]) {
    assertCode(() => assertImportSourcePath(bad), ErrorCodes.INVALID_ARGUMENT);
  }
});

test("normalizeCount enforces 1..max and fills in defaults", () => {
  assert.equal(MAX_NUM_HANDS, 8);
  assert.equal(MAX_NUM_POSES, 8);
  assert.equal(MAX_NUM_FACES, 8);
  assert.equal(normalizeCount("numPoses", undefined, 1, MAX_NUM_POSES), 1);
  assert.equal(normalizeCount("numFaces", 3, 1, MAX_NUM_FACES), 3);
  for (const bad of [0, -1, 1.5, 9, "2", null, NaN]) {
    assertCode(() => normalizeCount("numPoses", bad, 1, MAX_NUM_POSES), ErrorCodes.INVALID_ARGUMENT);
  }
});

test("checkBoolean and normalizeBoolean require booleans", () => {
  assert.doesNotThrow(() => checkBoolean("flag", undefined));
  assert.doesNotThrow(() => checkBoolean("flag", true));
  for (const bad of ["true", 0, null, {}]) {
    assertCode(() => checkBoolean("flag", bad), ErrorCodes.INVALID_ARGUMENT);
  }
  assert.equal(normalizeBoolean("flag", undefined, true), true);
  assert.equal(normalizeBoolean("flag", false, true), false);
  assertCode(() => normalizeBoolean("flag", "false", true), ErrorCodes.INVALID_ARGUMENT);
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

test("normalizeUpdateTaskOptions requires an object and rejects create-only options", () => {
  for (const bad of [undefined, null, "opts", 42, [], true]) {
    assertCode(() => normalizeUpdateTaskOptions(bad), ErrorCodes.INVALID_ARGUMENT);
  }
  assert.deepEqual(normalizeUpdateTaskOptions({}), {});
  const opts = { numHands: 3, minTrackingConfidence: 0.5 };
  assert.equal(normalizeUpdateTaskOptions(opts), opts);
  for (const field of ["delegate", "warmup", "cacheModelBytes", "modelBytes", "runningMode", "baseOptions", "modelAssetBuffer"]) {
    assertCode(() => normalizeUpdateTaskOptions({ [field]: "x" }), ErrorCodes.INVALID_ARGUMENT);
  }
  assert.doesNotThrow(() => normalizeUpdateTaskOptions({ delegate: undefined }));
});

test("normalizeUpdateTaskOptions validates counts, thresholds and booleans", () => {
  assert.doesNotThrow(() =>
    normalizeUpdateTaskOptions({
      numHands: 8,
      numPoses: 1,
      numFaces: 8,
      minHandDetectionConfidence: 0,
      minHandPresenceConfidence: 1,
      minPoseDetectionConfidence: 0.5,
      minPosePresenceConfidence: 0.5,
      minFaceDetectionConfidence: 0.5,
      minFacePresenceConfidence: 0.5,
      minFaceSuppressionThreshold: 0.3,
      minTrackingConfidence: 0.5,
      outputFaceBlendshapes: false,
      outputFacialTransformationMatrixes: true,
    }),
  );
  for (const bad of [0, 9, 1.5, "1", NaN]) {
    assertCode(() => normalizeUpdateTaskOptions({ numHands: bad }), ErrorCodes.INVALID_ARGUMENT);
    assertCode(() => normalizeUpdateTaskOptions({ numPoses: bad }), ErrorCodes.INVALID_ARGUMENT);
    assertCode(() => normalizeUpdateTaskOptions({ numFaces: bad }), ErrorCodes.INVALID_ARGUMENT);
  }
  for (const field of [
    "minHandDetectionConfidence",
    "minHandPresenceConfidence",
    "minPoseDetectionConfidence",
    "minPosePresenceConfidence",
    "minFaceDetectionConfidence",
    "minFacePresenceConfidence",
    "minFaceSuppressionThreshold",
    "minTrackingConfidence",
  ]) {
    assertCode(() => normalizeUpdateTaskOptions({ [field]: -0.1 }), ErrorCodes.INVALID_ARGUMENT);
    assertCode(() => normalizeUpdateTaskOptions({ [field]: 1.1 }), ErrorCodes.INVALID_ARGUMENT);
  }
  assertCode(() => normalizeUpdateTaskOptions({ outputFaceBlendshapes: "true" }), ErrorCodes.INVALID_ARGUMENT);
  assertCode(
    () => normalizeUpdateTaskOptions({ outputFacialTransformationMatrixes: 0 }),
    ErrorCodes.INVALID_ARGUMENT,
  );
});

test("normalizeStreamFramesOptions accepts documented fields and rejects invalid ones", () => {
  assert.deepEqual(normalizeStreamFramesOptions(undefined), {});
  const controller = new AbortController();
  const opts = { maxFps: 24, signal: controller.signal, latestOnly: false };
  assert.equal(normalizeStreamFramesOptions(opts), opts);
  for (const bad of [null, "opts", 7, []]) {
    assertCode(() => normalizeStreamFramesOptions(bad), ErrorCodes.INVALID_ARGUMENT);
  }
  for (const bad of [0, -1, NaN, Infinity, "30"]) {
    assertCode(() => normalizeStreamFramesOptions({ maxFps: bad }), ErrorCodes.INVALID_ARGUMENT);
  }
  for (const bad of ["true", 1, null]) {
    assertCode(() => normalizeStreamFramesOptions({ latestOnly: bad }), ErrorCodes.INVALID_ARGUMENT);
  }
  for (const bad of [null, {}, { aborted: true }]) {
    assertCode(() => normalizeStreamFramesOptions({ signal: bad }), ErrorCodes.INVALID_ARGUMENT);
  }
});
