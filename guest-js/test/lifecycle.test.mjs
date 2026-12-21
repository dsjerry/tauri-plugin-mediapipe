import test from "node:test";
import assert from "node:assert/strict";

import {
  MAX_CLOSED_IDS,
  createSerialQueue,
  nextTimestamp,
  rememberClosedId,
  shouldProcessFrame,
} from "../dist/lifecycle.js";

test("createSerialQueue runs operations one at a time in call order", async () => {
  const queue = createSerialQueue();
  const events = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });

  const first = queue.run(async () => {
    events.push("start1");
    await gate;
    events.push("end1");
    return 1;
  });
  const second = queue.run(async () => {
    events.push("start2");
    return 2;
  });

  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(events, ["start1"]);

  release();
  assert.equal(await first, 1);
  assert.equal(await second, 2);
  assert.deepEqual(events, ["start1", "end1", "start2"]);
});

test("createSerialQueue keeps going after a rejected operation", async () => {
  const queue = createSerialQueue();
  const failing = queue.run(async () => {
    throw new Error("nope");
  });
  const next = queue.run(() => "ok");
  await assert.rejects(failing, /nope/);
  assert.equal(await next, "ok");
});

test("createSerialQueue exposes pending/busy across queued, running and settled operations", async () => {
  const queue = createSerialQueue();
  assert.equal(queue.busy, false);
  assert.equal(queue.pending, 0);

  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const first = queue.run(async () => {
    await gate;
    return 1;
  });
  assert.equal(queue.busy, true, "busy as soon as an operation is enqueued");
  assert.equal(queue.pending, 1);
  const second = queue.run(() => {
    throw new Error("boom");
  });
  assert.equal(queue.busy, true);
  assert.equal(queue.pending, 2, "queued operations count as busy too");

  release();
  assert.equal(await first, 1);
  await assert.rejects(second, /boom/);
  assert.equal(queue.busy, false, "settling (including rejection) clears busy");
  assert.equal(queue.pending, 0);

  const third = queue.run(() => 3);
  assert.equal(queue.busy, true);
  assert.equal(queue.pending, 1);
  assert.equal(await third, 3);
  assert.equal(queue.busy, false);
});

test("rememberClosedId keeps the newest ids bounded", () => {
  const closed = new Set();
  rememberClosedId(closed, "a", 3);
  rememberClosedId(closed, "b", 3);
  rememberClosedId(closed, "c", 3);
  assert.deepEqual([...closed], ["a", "b", "c"]);

  rememberClosedId(closed, "b", 3); // refreshed, now newest
  assert.deepEqual([...closed], ["a", "c", "b"]);

  rememberClosedId(closed, "d", 3);
  assert.deepEqual([...closed], ["c", "b", "d"]);
  assert.equal(closed.has("a"), false);
});

test("rememberClosedId defaults to MAX_CLOSED_IDS", () => {
  const closed = new Set();
  for (let i = 0; i < MAX_CLOSED_IDS + 20; i++) rememberClosedId(closed, `task-${i}`);
  assert.equal(closed.size, MAX_CLOSED_IDS);
  assert.equal(closed.has("task-0"), false);
  assert.equal(closed.has(`task-${MAX_CLOSED_IDS + 19}`), true);
});

test("nextTimestamp stays monotonic across stall, rollback and restart", () => {
  assert.equal(nextTimestamp(100, 0), 100);
  assert.equal(nextTimestamp(100, 100), 101);
  assert.equal(nextTimestamp(99.5, 100), 101);
  assert.equal(nextTimestamp(250, 100), 250);

  // Simulates stop/start on one task: timestamps never go backwards even when
  // performance.now() returns the same reading again.
  const readings = [10, 10, 10, 12, 11, 12];
  let last = 0;
  const issued = readings.map((now) => {
    last = nextTimestamp(now, last);
    return last;
  });
  for (let i = 1; i < issued.length; i++) {
    assert.ok(issued[i] > issued[i - 1], `ts ${i} must increase: ${issued}`);
  }
});

test("shouldProcessFrame allows every frame without maxFps or before the first frame", () => {
  assert.equal(shouldProcessFrame(100, 0, undefined), true);
  assert.equal(shouldProcessFrame(100, null, 10), true);
  assert.equal(shouldProcessFrame(100, 0, 10), true);
  assert.equal(shouldProcessFrame(99, 0, 10), false);
  assert.equal(shouldProcessFrame(200, 100, 10), true);
  assert.equal(shouldProcessFrame(150, 100, 5), false);
});

test("shouldProcessFrame tolerates a clock reading that goes backwards", () => {
  assert.equal(shouldProcessFrame(50, 100, 1), true);
});
