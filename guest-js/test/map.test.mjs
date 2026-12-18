import test from "node:test";
import assert from "node:assert/strict";

import {
  mapDetectionResult,
  mapFaceResult,
  mapGestureResult,
  mapHandResult,
  mapHands,
  mapPoseResult,
  toLandmark,
} from "../dist/map.js";

const hand = (x, y, z) => ({ x, y, z });
const category = (categoryName, score) => ({ categoryName, score });

const sample = {
  landmarks: [[hand(0.1, 0.2, 0.3), hand(0.4, 0.5, -0.1)]],
  worldLandmarks: [[hand(0, 0, 0), hand(0.01, 0.02, 0.03)]],
  handedness: [[category("Right", 0.97)]],
};

test("toLandmark copies only x, y, z", () => {
  assert.deepEqual(toLandmark({ x: 1, y: 2, z: 3, extra: 4 }), { x: 1, y: 2, z: 3 });
});

test("mapHands maps landmarks, world landmarks and handedness", () => {
  const hands = mapHands(sample);
  assert.equal(hands.length, 1);
  assert.equal(hands[0].handedness, "Right");
  assert.equal(hands[0].handednessScore, 0.97);
  assert.deepEqual(hands[0].landmarks, [hand(0.1, 0.2, 0.3), hand(0.4, 0.5, -0.1)]);
  assert.deepEqual(hands[0].worldLandmarks, [hand(0, 0, 0), hand(0.01, 0.02, 0.03)]);
});

test("mapHands falls back to handednesses and defaults missing fields", () => {
  const hands = mapHands({
    landmarks: [[hand(0, 0, 0)]],
    handednesses: [[category("Left", 0.5)]],
  });
  assert.equal(hands[0].handedness, "Left");
  assert.equal(hands[0].handednessScore, 0.5);
  assert.deepEqual(hands[0].worldLandmarks, []);

  const none = mapHands({ landmarks: [[hand(0, 0, 0)]] });
  assert.equal(none[0].handedness, "Unknown");
  assert.equal(none[0].handednessScore, 0);
});

test("mapHandResult wraps hands", () => {
  assert.deepEqual(mapHandResult(sample).hands, mapHands(sample));
});

test("mapGestureResult flattens gestures with the hand index", () => {
  const result = mapGestureResult({
    ...sample,
    landmarks: [sample.landmarks[0], sample.landmarks[0]],
    worldLandmarks: [sample.worldLandmarks[0], sample.worldLandmarks[0]],
    handedness: [sample.handedness[0], [category("Left", 0.8)]],
    gestures: [
      [category("Open_Palm", 0.65), category("None", 0.2)],
      [category("Victory", 0.9)],
    ],
  });
  assert.equal(result.hands.length, 2);
  assert.deepEqual(result.gestures, [
    { categoryName: "Open_Palm", score: 0.65, handIndex: 0 },
    { categoryName: "None", score: 0.2, handIndex: 0 },
    { categoryName: "Victory", score: 0.9, handIndex: 1 },
  ]);
});

test("mapGestureResult defaults gestures to an empty array", () => {
  assert.deepEqual(mapGestureResult(sample).gestures, []);
});

test("mapping does not mutate MediaPipe's result", () => {
  const input = JSON.parse(JSON.stringify(sample));
  mapGestureResult(input);
  assert.deepEqual(input, sample);
});

test("toLandmark keeps visibility/presence only when present", () => {
  assert.deepEqual(toLandmark({ x: 1, y: 2, z: 3, visibility: 0.9, presence: 0.8 }), {
    x: 1,
    y: 2,
    z: 3,
    visibility: 0.9,
    presence: 0.8,
  });
  const plain = toLandmark({ x: 1, y: 2, z: 3 });
  assert.deepEqual(plain, { x: 1, y: 2, z: 3 });
  assert.equal(Object.hasOwn(plain, "visibility"), false);
  assert.equal(Object.hasOwn(plain, "presence"), false);
});

test("mapPoseResult maps poses, world landmarks, visibility and presence", () => {
  const result = mapPoseResult({
    landmarks: [
      [
        { x: 0.1, y: 0.2, z: 0.3, visibility: 0.95, presence: 0.9 },
        { x: 0.4, y: 0.5, z: 0.6, visibility: 0.5 },
      ],
      [{ x: 0.7, y: 0.8, z: 0.9, presence: 0.4 }],
    ],
    worldLandmarks: [
      [{ x: 1, y: 2, z: 3 }],
      [{ x: 4, y: 5, z: 6 }],
    ],
  });
  assert.deepEqual(result, {
    poses: [
      {
        landmarks: [
          { x: 0.1, y: 0.2, z: 0.3, visibility: 0.95, presence: 0.9 },
          { x: 0.4, y: 0.5, z: 0.6, visibility: 0.5 },
        ],
        worldLandmarks: [{ x: 1, y: 2, z: 3 }],
      },
      {
        landmarks: [{ x: 0.7, y: 0.8, z: 0.9, presence: 0.4 }],
        worldLandmarks: [{ x: 4, y: 5, z: 6 }],
      },
    ],
  });
});

test("mapPoseResult handles empty and missing world landmarks", () => {
  assert.deepEqual(mapPoseResult({ landmarks: [] }), { poses: [] });
  assert.deepEqual(mapPoseResult({ landmarks: [[{ x: 0, y: 0, z: 0 }]] }), {
    poses: [{ landmarks: [{ x: 0, y: 0, z: 0 }], worldLandmarks: [] }],
  });
});

test("mapDetectionResult copies boxes, categories and keypoints", () => {
  const result = mapDetectionResult({
    detections: [
      {
        boundingBox: { originX: 10, originY: 20, width: 30, height: 40, angle: 0 },
        categories: [
          { index: 0, categoryName: "face", displayName: "Face", score: 0.98 },
          { index: 1, categoryName: "other", score: 0.02 },
        ],
        keypoints: [
          { x: 0.1, y: 0.2, label: "left_eye", score: 0.9 },
          { x: 0.3, y: 0.4, visibility: 0.7 },
        ],
      },
    ],
  });
  assert.deepEqual(result, {
    detections: [
      {
        boundingBox: { originX: 10, originY: 20, width: 30, height: 40, angle: 0 },
        categories: [
          { index: 0, categoryName: "face", displayName: "Face", score: 0.98 },
          { index: 1, categoryName: "other", score: 0.02 },
        ],
        keypoints: [
          { x: 0.1, y: 0.2, z: 0 },
          { x: 0.3, y: 0.4, z: 0, visibility: 0.7 },
        ],
      },
    ],
  });
});

test("mapDetectionResult handles empty results and missing optional pieces", () => {
  assert.deepEqual(mapDetectionResult({ detections: [] }), { detections: [] });
  assert.deepEqual(mapDetectionResult({}), { detections: [] });
  assert.deepEqual(mapDetectionResult({ detections: [{}] }), {
    detections: [
      {
        boundingBox: { originX: 0, originY: 0, width: 0, height: 0 },
        categories: [],
        keypoints: [],
      },
    ],
  });
});

test("mapFaceResult maps landmarks, blendshapes and transformation matrices", () => {
  const matrix = Array.from({ length: 16 }, (_, i) => i / 10);
  const result = mapFaceResult({
    faceLandmarks: [
      [
        { x: 0.1, y: 0.2, z: 0.3, visibility: 0.8 },
        { x: 0.4, y: 0.5, z: 0.6 },
      ],
    ],
    faceBlendshapes: [
      {
        categories: [
          { index: 0, categoryName: "_neutral", score: 0.4 },
          { index: 25, categoryName: "jawOpen", score: 0.7 },
        ],
      },
    ],
    facialTransformationMatrixes: [{ rows: 4, columns: 4, data: matrix }],
  });
  assert.deepEqual(result, {
    faces: [
      {
        landmarks: [
          { x: 0.1, y: 0.2, z: 0.3, visibility: 0.8 },
          { x: 0.4, y: 0.5, z: 0.6 },
        ],
        blendshapes: [
          { index: 0, categoryName: "_neutral", score: 0.4 },
          { index: 25, categoryName: "jawOpen", score: 0.7 },
        ],
        transformationMatrix: matrix,
      },
    ],
  });
  // The matrix array must be a copy, not MediaPipe's own array.
  assert.notEqual(result.faces[0].transformationMatrix, matrix);
});

test("mapFaceResult omits blendshapes/matrix when MediaPipe did not output them", () => {
  const result = mapFaceResult({
    faceLandmarks: [[{ x: 0, y: 0, z: 0 }]],
    faceBlendshapes: [],
    facialTransformationMatrixes: [],
  });
  assert.deepEqual(result, { faces: [{ landmarks: [{ x: 0, y: 0, z: 0 }] }] });
  assert.equal(Object.hasOwn(result.faces[0], "blendshapes"), false);
  assert.equal(Object.hasOwn(result.faces[0], "transformationMatrix"), false);
  assert.deepEqual(mapFaceResult({}), { faces: [] });
});

test("new mapping functions do not mutate their input", () => {
  const pose = {
    landmarks: [[{ x: 0.1, y: 0.2, z: 0.3, visibility: 0.9 }]],
    worldLandmarks: [[{ x: 1, y: 2, z: 3 }]],
  };
  const poseCopy = JSON.parse(JSON.stringify(pose));
  mapPoseResult(pose);
  assert.deepEqual(pose, poseCopy);

  const detection = {
    detections: [
      {
        boundingBox: { originX: 1, originY: 2, width: 3, height: 4 },
        categories: [{ index: 0, categoryName: "face", score: 0.9 }],
        keypoints: [{ x: 0.1, y: 0.2 }],
      },
    ],
  };
  const detectionCopy = JSON.parse(JSON.stringify(detection));
  mapDetectionResult(detection);
  assert.deepEqual(detection, detectionCopy);

  const face = {
    faceLandmarks: [[{ x: 0.1, y: 0.2, z: 0.3 }]],
    faceBlendshapes: [{ categories: [{ index: 0, categoryName: "a", score: 1 }] }],
    facialTransformationMatrixes: [{ rows: 4, columns: 4, data: [1, 2] }],
  };
  const faceCopy = JSON.parse(JSON.stringify(face));
  mapFaceResult(face);
  assert.deepEqual(face, faceCopy);
});
