import test from "node:test";
import assert from "node:assert/strict";

import {
  hasNewFrame,
  isRunning,
  isVideoElementLike,
  nextTimestamp,
  shouldProcessFrame,
  start,
  stop,
  videoHasNewFrame,
} from "../dist/stream.js";

function assertCode(promise, code) {
  return assert.rejects(promise, (err) => {
    assert.equal(err.code, code);
    return true;
  });
}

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

test("isVideoElementLike works without a DOM via duck typing", () => {
  assert.equal(isVideoElementLike(null), false);
  assert.equal(isVideoElementLike(undefined), false);
  assert.equal(isVideoElementLike({}), false);
  assert.equal(isVideoElementLike({ readyState: 2, currentTime: 1.5 }), true);
});

test("hasNewFrame uses the video rules for video-like sources and accepts other frames", () => {
  const video = { readyState: 2, currentTime: 1.5 };
  assert.equal(hasNewFrame(video, -1), true);
  assert.equal(hasNewFrame(video, 1.5), false);
  assert.equal(hasNewFrame({ readyState: 1, currentTime: 1.5 }, -1), false);
  assert.equal(hasNewFrame({ width: 64, height: 64 }, -1), true);
});

test("shouldProcessFrame enforces the optional maxFps interval", () => {
  assert.equal(shouldProcessFrame(1000, 0, undefined), true);
  assert.equal(shouldProcessFrame(1000, null, 30), true);
  assert.equal(shouldProcessFrame(1034, 1000, 30), true);
  assert.equal(shouldProcessFrame(1033, 1000, 30), false);
});

test("start rejects invalid onResult, options and aborted signals with MP_INVALID_ARGUMENT", async () => {
  await assertCode(start("missing", {}, null), "MP_INVALID_ARGUMENT");
  await assertCode(start("missing", {}, "not a function"), "MP_INVALID_ARGUMENT");
  await assertCode(start("missing", {}, () => {}, null), "MP_INVALID_ARGUMENT");
  await assertCode(start("missing", {}, () => {}, { maxFps: 0 }), "MP_INVALID_ARGUMENT");
  await assertCode(start("missing", {}, () => {}, { maxFps: "30" }), "MP_INVALID_ARGUMENT");
  await assertCode(start("missing", {}, () => {}, { maxFps: 30, onError: "nope" }), "MP_INVALID_ARGUMENT");
  await assertCode(start("missing", {}, () => {}, { signal: AbortSignal.abort() }), "MP_INVALID_ARGUMENT");
});

test("start keeps the task-not-found code for valid arguments", async () => {
  await assertCode(start("missing", {}, () => {}), "MP_TASK_NOT_FOUND");
  await assertCode(start("missing", {}, () => {}, { maxFps: 24, signal: new AbortController().signal }), "MP_TASK_NOT_FOUND");
});

test("stop and isRunning report missing streams without throwing", () => {
  assert.equal(isRunning("missing"), false);
  assert.equal(stop("missing"), false);
});
