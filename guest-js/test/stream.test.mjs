import test from "node:test";
import assert from "node:assert/strict";

import { nextTimestamp, videoHasNewFrame } from "../dist/stream.js";

test("videoHasNewFrame ignores videos that are not ready", () => {
  assert.equal(videoHasNewFrame(0, 4.2, -1), false);
  assert.equal(videoHasNewFrame(1, 4.2, -1), false);
});

test("videoHasNewFrame accepts a ready video with a new currentTime", () => {
  assert.equal(videoHasNewFrame(2, 4.2, -1), true);
  assert.equal(videoHasNewFrame(3, 0, 0.033), true);
});

test("videoHasNewFrame rejects the same frame twice", () => {
  assert.equal(videoHasNewFrame(2, 4.2, 4.2), false);
  assert.equal(videoHasNewFrame(4, 0, 0), false);
});

test("nextTimestamp is strictly increasing even when the clock stalls or jumps back", () => {
  assert.equal(nextTimestamp(100, 0), 100);
  assert.equal(nextTimestamp(100, 100), 101);
  assert.equal(nextTimestamp(99.5, 100), 101);
  assert.equal(nextTimestamp(250, 100), 250);
});
