import test from "node:test";
import assert from "node:assert/strict";

import { TASK_ADAPTERS, getAdapter } from "../dist/adapters.js";
import { MODEL_NAMES } from "../dist/validate.js";

function assertCode(fn, code) {
  assert.throws(fn, (err) => {
    assert.equal(err.code, code);
    return true;
  });
}

const bytes = new Uint8Array([1, 2, 3]);

test("the adapter registry has one adapter per manifest model and rejects unknown kinds", () => {
  assert.deepEqual(Object.keys(TASK_ADAPTERS).sort(), [...MODEL_NAMES].sort());
  for (const [kind, adapter] of Object.entries(TASK_ADAPTERS)) {
    assert.equal(adapter.kind, kind);
    assert.equal(getAdapter(kind), adapter);
    for (const method of ["normalizeOptions", "createOptions", "updateOptions", "create", "setRunningMode", "warmup", "detectImage", "detectVideo", "mapResult"]) {
      assert.equal(typeof adapter[method], "function", `${kind}.${method}`);
    }
  }
  assertCode(() => getAdapter("object_detector"), "MP_UNKNOWN_MODEL");
});

test("hand and gesture adapters keep their existing defaults and options", () => {
  const hand = getAdapter("hand_landmarker");
  const handConfig = hand.normalizeOptions({});
  assert.deepEqual(handConfig, { delegate: "GPU", numHands: 2 });
  assert.deepEqual(hand.createOptions(bytes, handConfig), {
    baseOptions: { modelAssetBuffer: bytes, delegate: "GPU" },
    runningMode: "IMAGE",
    numHands: 2,
  });

  const gesture = getAdapter("gesture_recognizer");
  const gestureConfig = gesture.normalizeOptions({
    delegate: "CPU",
    numHands: 3,
    minHandDetectionConfidence: 0.6,
    minHandPresenceConfidence: 0.7,
    minTrackingConfidence: 0.8,
  });
  assert.deepEqual(gestureConfig, {
    delegate: "CPU",
    numHands: 3,
    minHandDetectionConfidence: 0.6,
    minHandPresenceConfidence: 0.7,
    minTrackingConfidence: 0.8,
  });
  assert.deepEqual(gesture.createOptions(bytes, gestureConfig), {
    baseOptions: { modelAssetBuffer: bytes, delegate: "CPU" },
    runningMode: "IMAGE",
    numHands: 3,
    minHandDetectionConfidence: 0.6,
    minHandPresenceConfidence: 0.7,
    minTrackingConfidence: 0.8,
  });
});

test("pose adapter defaults numPoses to 1, hides masks and maps thresholds", () => {
  const pose = getAdapter("pose_landmarker");
  const defaults = pose.normalizeOptions({});
  assert.deepEqual(defaults, { delegate: "GPU", numHands: 0, numPoses: 1 });
  assert.deepEqual(pose.createOptions(bytes, defaults), {
    baseOptions: { modelAssetBuffer: bytes, delegate: "GPU" },
    runningMode: "IMAGE",
    numPoses: 1,
    outputSegmentationMasks: false,
  });

  const custom = pose.normalizeOptions({
    delegate: "CPU",
    numPoses: 4,
    minPoseDetectionConfidence: 0.4,
    minPosePresenceConfidence: 0.5,
    minTrackingConfidence: 0.6,
  });
  assert.deepEqual(custom, {
    delegate: "CPU",
    numHands: 0,
    numPoses: 4,
    minPoseDetectionConfidence: 0.4,
    minPosePresenceConfidence: 0.5,
    minTrackingConfidence: 0.6,
  });
  assert.deepEqual(pose.createOptions(bytes, custom), {
    baseOptions: { modelAssetBuffer: bytes, delegate: "CPU" },
    runningMode: "IMAGE",
    numPoses: 4,
    outputSegmentationMasks: false,
    minPoseDetectionConfidence: 0.4,
    minPosePresenceConfidence: 0.5,
    minTrackingConfidence: 0.6,
  });

  for (const bad of [0, 9, 1.5, "1"]) {
    assertCode(() => pose.normalizeOptions({ numPoses: bad }), "MP_INVALID_ARGUMENT");
  }
  for (const bad of [-0.1, 1.1, NaN]) {
    assertCode(() => pose.normalizeOptions({ minPoseDetectionConfidence: bad }), "MP_INVALID_ARGUMENT");
    assertCode(() => pose.normalizeOptions({ minPosePresenceConfidence: bad }), "MP_INVALID_ARGUMENT");
    assertCode(() => pose.normalizeOptions({ minTrackingConfidence: bad }), "MP_INVALID_ARGUMENT");
  }
});

test("face_detector adapter maps minFace* options to MediaPipe's detector names", () => {
  const detector = getAdapter("face_detector");
  const defaults = detector.normalizeOptions({});
  assert.deepEqual(defaults, { delegate: "GPU", numHands: 0 });
  assert.deepEqual(detector.createOptions(bytes, defaults), {
    baseOptions: { modelAssetBuffer: bytes, delegate: "GPU" },
    runningMode: "IMAGE",
  });

  const custom = detector.normalizeOptions({
    delegate: "CPU",
    minFaceDetectionConfidence: 0.7,
    minFaceSuppressionThreshold: 0.25,
  });
  assert.deepEqual(custom, {
    delegate: "CPU",
    numHands: 0,
    minFaceDetectionConfidence: 0.7,
    minFaceSuppressionThreshold: 0.25,
  });
  const options = detector.createOptions(bytes, custom);
  assert.deepEqual(options, {
    baseOptions: { modelAssetBuffer: bytes, delegate: "CPU" },
    runningMode: "IMAGE",
    minDetectionConfidence: 0.7,
    minSuppressionThreshold: 0.25,
  });
  assert.equal(Object.hasOwn(options, "minFaceDetectionConfidence"), false);
  assert.equal(Object.hasOwn(options, "minFaceSuppressionThreshold"), false);

  for (const field of ["minFaceDetectionConfidence", "minFaceSuppressionThreshold"]) {
    assertCode(() => detector.normalizeOptions({ [field]: -0.1 }), "MP_INVALID_ARGUMENT");
    assertCode(() => detector.normalizeOptions({ [field]: 1.1 }), "MP_INVALID_ARGUMENT");
    assertCode(() => detector.normalizeOptions({ [field]: "0.5" }), "MP_INVALID_ARGUMENT");
  }
});

test("face_landmarker adapter defaults numFaces=1 and output switches=true", () => {
  const face = getAdapter("face_landmarker");
  const defaults = face.normalizeOptions({});
  assert.deepEqual(defaults, {
    delegate: "GPU",
    numHands: 0,
    numFaces: 1,
    outputFaceBlendshapes: true,
    outputFacialTransformationMatrixes: true,
  });
  assert.deepEqual(face.createOptions(bytes, defaults), {
    baseOptions: { modelAssetBuffer: bytes, delegate: "GPU" },
    runningMode: "IMAGE",
    numFaces: 1,
    outputFaceBlendshapes: true,
    outputFacialTransformationMatrixes: true,
  });

  const custom = face.normalizeOptions({
    delegate: "CPU",
    numFaces: 5,
    minFaceDetectionConfidence: 0.3,
    minFacePresenceConfidence: 0.4,
    minTrackingConfidence: 0.5,
    outputFaceBlendshapes: false,
    outputFacialTransformationMatrixes: false,
  });
  assert.deepEqual(custom, {
    delegate: "CPU",
    numHands: 0,
    numFaces: 5,
    minFaceDetectionConfidence: 0.3,
    minFacePresenceConfidence: 0.4,
    minTrackingConfidence: 0.5,
    outputFaceBlendshapes: false,
    outputFacialTransformationMatrixes: false,
  });
  assert.deepEqual(face.createOptions(bytes, custom), {
    baseOptions: { modelAssetBuffer: bytes, delegate: "CPU" },
    runningMode: "IMAGE",
    numFaces: 5,
    outputFaceBlendshapes: false,
    outputFacialTransformationMatrixes: false,
    minFaceDetectionConfidence: 0.3,
    minFacePresenceConfidence: 0.4,
    minTrackingConfidence: 0.5,
  });

  for (const bad of [0, 9, 1.5, "1"]) {
    assertCode(() => face.normalizeOptions({ numFaces: bad }), "MP_INVALID_ARGUMENT");
  }
  for (const field of ["minFaceDetectionConfidence", "minFacePresenceConfidence", "minTrackingConfidence"]) {
    assertCode(() => face.normalizeOptions({ [field]: -0.1 }), "MP_INVALID_ARGUMENT");
    assertCode(() => face.normalizeOptions({ [field]: 1.1 }), "MP_INVALID_ARGUMENT");
  }
  assertCode(() => face.normalizeOptions({ outputFaceBlendshapes: "false" }), "MP_INVALID_ARGUMENT");
  assertCode(
    () => face.normalizeOptions({ outputFacialTransformationMatrixes: 0 }),
    "MP_INVALID_ARGUMENT",
  );
});

test("each adapter's mapResult dispatches to its own result shape", () => {
  assert.deepEqual(getAdapter("hand_landmarker").mapResult({ landmarks: [] }), { hands: [] });
  assert.deepEqual(getAdapter("gesture_recognizer").mapResult({ landmarks: [], gestures: [] }), {
    hands: [],
    gestures: [],
  });
  assert.deepEqual(
    getAdapter("pose_landmarker").mapResult({
      landmarks: [[{ x: 0, y: 0, z: 0, visibility: 0.5 }]],
      worldLandmarks: [[]],
    }),
    { poses: [{ landmarks: [{ x: 0, y: 0, z: 0, visibility: 0.5 }], worldLandmarks: [] }] },
  );
  assert.deepEqual(getAdapter("face_detector").mapResult({ detections: [] }), { detections: [] });
  assert.deepEqual(getAdapter("face_landmarker").mapResult({ faceLandmarks: [] }), { faces: [] });
});

test("updateOptions maps only supplied, kind-applicable fields to MediaPipe names", () => {
  const hand = getAdapter("hand_landmarker").updateOptions({
    numHands: 4,
    minHandDetectionConfidence: 0.2,
    minHandPresenceConfidence: 0.3,
    minTrackingConfidence: 0.4,
    numPoses: 3, // ignored on hand tasks
    outputFaceBlendshapes: false, // ignored on hand tasks
  });
  assert.deepEqual(hand, {
    config: {
      numHands: 4,
      minHandDetectionConfidence: 0.2,
      minHandPresenceConfidence: 0.3,
      minTrackingConfidence: 0.4,
    },
    options: {
      numHands: 4,
      minHandDetectionConfidence: 0.2,
      minHandPresenceConfidence: 0.3,
      minTrackingConfidence: 0.4,
    },
  });
  for (const field of ["baseOptions", "modelAssetBuffer", "runningMode"]) {
    assert.equal(Object.hasOwn(hand.options, field), false);
  }

  const gesture = getAdapter("gesture_recognizer").updateOptions({ numHands: 1 });
  assert.deepEqual(gesture, { config: { numHands: 1 }, options: { numHands: 1 } });

  const pose = getAdapter("pose_landmarker").updateOptions({
    numPoses: 5,
    minPoseDetectionConfidence: 0.1,
    minPosePresenceConfidence: 0.2,
    minTrackingConfidence: 0.3,
  });
  assert.deepEqual(pose, {
    config: {
      numPoses: 5,
      minPoseDetectionConfidence: 0.1,
      minPosePresenceConfidence: 0.2,
      minTrackingConfidence: 0.3,
    },
    options: {
      numPoses: 5,
      minPoseDetectionConfidence: 0.1,
      minPosePresenceConfidence: 0.2,
      minTrackingConfidence: 0.3,
    },
  });

  const detector = getAdapter("face_detector").updateOptions({
    minFaceDetectionConfidence: 0.7,
    minFaceSuppressionThreshold: 0.25,
    minHandDetectionConfidence: 0.5, // ignored on face_detector
  });
  assert.deepEqual(detector, {
    config: { minFaceDetectionConfidence: 0.7, minFaceSuppressionThreshold: 0.25 },
    options: { minDetectionConfidence: 0.7, minSuppressionThreshold: 0.25 },
  });
  assert.equal(Object.hasOwn(detector.options, "minFaceDetectionConfidence"), false);
  assert.equal(Object.hasOwn(detector.options, "minFaceSuppressionThreshold"), false);

  const face = getAdapter("face_landmarker").updateOptions({
    numFaces: 3,
    minFaceDetectionConfidence: 0.4,
    minFacePresenceConfidence: 0.5,
    minTrackingConfidence: 0.6,
    outputFaceBlendshapes: false,
    outputFacialTransformationMatrixes: false,
  });
  assert.deepEqual(face, {
    config: {
      numFaces: 3,
      minFaceDetectionConfidence: 0.4,
      minFacePresenceConfidence: 0.5,
      minTrackingConfidence: 0.6,
      outputFaceBlendshapes: false,
      outputFacialTransformationMatrixes: false,
    },
    options: {
      numFaces: 3,
      minFaceDetectionConfidence: 0.4,
      minFacePresenceConfidence: 0.5,
      minTrackingConfidence: 0.6,
      outputFaceBlendshapes: false,
      outputFacialTransformationMatrixes: false,
    },
  });
});

test("updateOptions validates supplied values and returns empty patches for no-op updates", () => {
  for (const [kind, field, bad] of [
    ["hand_landmarker", "numHands", 0],
    ["hand_landmarker", "numHands", 9],
    ["hand_landmarker", "minHandDetectionConfidence", 1.5],
    ["pose_landmarker", "numPoses", 1.2],
    ["pose_landmarker", "minPosePresenceConfidence", -0.1],
    ["face_detector", "minFaceSuppressionThreshold", "0.5"],
    ["face_landmarker", "numFaces", 0],
    ["face_landmarker", "outputFaceBlendshapes", "false"],
    ["face_landmarker", "outputFacialTransformationMatrixes", 1],
  ]) {
    assertCode(() => getAdapter(kind).updateOptions({ [field]: bad }), "MP_INVALID_ARGUMENT");
  }
  const noop = getAdapter("hand_landmarker").updateOptions({});
  assert.deepEqual(noop, { config: {}, options: {} });
});
