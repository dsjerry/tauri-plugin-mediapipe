import test from "node:test";
import assert from "node:assert/strict";

import { mapGestureResult, mapHandResult, mapHands, toLandmark } from "../dist/map.js";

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
