import test from "node:test";
import assert from "node:assert/strict";

import { ErrorCodes, MediaPipeError } from "../dist/errors.js";
import { updateEntry } from "../dist/engine.js";
import { createSerialQueue } from "../dist/lifecycle.js";
import { MAX_ITERATOR_QUEUE, StreamManager } from "../dist/stream.js";

function makeHarness(options = {}) {
  const { processingMs = 5, detect, initialize = true } = options;
  const clock = {
    now: 0,
    advance(ms) {
      this.now += ms;
    },
  };
  const rafs = new Map();
  let nextRafId = 1;
  const entry = {
    id: "t",
    kind: "hand_landmarker",
    task: {},
    mode: "IMAGE",
    config: { delegate: "CPU", numHands: 1 },
    closed: false,
    lastTs: 0,
    queue: null,
    closePromise: null,
  };
  const calls = { prepared: 0, detect: 0, lookedUp: 0 };
  const deps = {
    getEntry(id) {
      calls.lookedUp++;
      if (id !== entry.id) {
        throw new MediaPipeError(ErrorCodes.TASK_NOT_FOUND, `task ${id} does not exist`);
      }
      return entry;
    },
    assertInitialized() {
      if (!initialize) {
        throw new MediaPipeError(ErrorCodes.NOT_INITIALIZED, "call init() first");
      }
    },
    async prepareStream(e) {
      calls.prepared++;
      e.mode = "VIDEO";
    },
    detectVideo(e, source, ts) {
      calls.detect++;
      if (detect) return detect(e, source, ts, clock);
      clock.now += processingMs;
      return { hands: [] };
    },
    now: () => clock.now,
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafs.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      rafs.delete(id);
    },
  };
  const manager = new StreamManager(deps);
  function tickOnce() {
    assert.equal(rafs.size, 1, "expected exactly one scheduled animation tick");
    const [id, cb] = rafs.entries().next().value;
    rafs.delete(id);
    cb();
  }
  return { manager, entry, rafs, clock, calls, tickOnce };
}

function assertCode(promise, code) {
  return assert.rejects(promise, (err) => {
    assert.equal(err.code, code);
    return true;
  });
}

test("StreamManager tracks frames, processing time, fps and caches final stats after stop", async () => {
  const h = makeHarness({ processingMs: 5 });
  const results = [];
  await h.manager.start("t", {}, (r) => results.push(r));
  assert.equal(results.length, 1, "first frame is processed on the starting tick");
  assert.equal(h.entry.mode, "VIDEO");

  let stats = h.manager.stats("t");
  assert.deepEqual(stats, {
    frames: 1,
    skippedFrames: 0,
    fps: 1,
    avgProcessingMs: 5,
    lastProcessingMs: 5,
    lastResultAt: 5,
    paused: false,
    lastError: null,
  });

  h.tickOnce();
  stats = h.manager.stats("t");
  assert.equal(stats.frames, 2);
  assert.equal(stats.avgProcessingMs, 5);
  assert.equal(stats.lastProcessingMs, 5);
  assert.equal(stats.fps, 2);
  assert.equal(stats.lastResultAt, 10);
  assert.equal(h.entry.lastTs, 5);

  assert.equal(h.manager.stop("t"), true);
  assert.equal(h.manager.isRunning("t"), false);
  assert.equal(h.manager.stop("t"), false);
  const cached = h.manager.stats("t");
  assert.deepEqual(cached, {
    frames: 2,
    skippedFrames: 0,
    fps: 2,
    avgProcessingMs: 5,
    lastProcessingMs: 5,
    lastResultAt: 10,
    paused: false,
    lastError: null,
  });

  // A new stream for the same task id replaces the cached snapshot on start.
  await h.manager.start("t", {}, () => {});
  assert.equal(h.manager.stats("t").frames, 1);
  h.manager.stop("t");
});

test("skippedFrames counts no-new-frame ticks and maxFps throttling", async () => {
  const h = makeHarness({ processingMs: 5 });
  const video = { readyState: 2, currentTime: 1 };
  await h.manager.start("t", video, () => {}, { maxFps: 10 });
  assert.equal(h.manager.stats("t").frames, 1);

  h.tickOnce(); // same currentTime: no new frame
  assert.equal(h.manager.stats("t").frames, 1);
  assert.equal(h.manager.stats("t").skippedFrames, 1);

  video.currentTime = 2;
  h.tickOnce(); // maxFps 10 -> 100ms interval, only 5ms elapsed
  assert.equal(h.manager.stats("t").frames, 1);
  assert.equal(h.manager.stats("t").skippedFrames, 2);

  h.clock.advance(100);
  h.tickOnce();
  assert.equal(h.manager.stats("t").frames, 2);
  assert.equal(h.manager.stats("t").skippedFrames, 2);
  h.manager.stop("t");
});

test("pauseStream/resumeStream stop and restart ticking without leaving VIDEO mode", async () => {
  const h = makeHarness({ processingMs: 5 });
  await h.manager.start("t", {}, () => {});
  assert.equal(h.manager.stats("t").frames, 1);
  assert.equal(h.entry.lastTs, 1);
  assert.equal(h.rafs.size, 1);

  assert.equal(h.manager.pause("t"), true);
  assert.equal(h.manager.pause("t"), false, "already paused");
  assert.equal(h.rafs.size, 0, "pause cancels the pending animation tick");
  assert.equal(h.entry.mode, "VIDEO");
  const paused = h.manager.stats("t");
  assert.equal(paused.paused, true);
  assert.equal(paused.frames, 1);
  assert.equal(paused.skippedFrames, 1, "the cancelled pending tick counts as skipped");

  assert.equal(h.manager.resume("t"), true);
  assert.equal(h.manager.resume("t"), false, "not paused anymore");
  assert.equal(h.rafs.size, 1);
  assert.equal(h.manager.stats("t").paused, false);
  assert.equal(h.manager.stats("t").frames, 2, "resume processes the next tick");
  assert.ok(h.entry.lastTs > 1, "timestamps stay monotonic across pause/resume");

  assert.equal(h.manager.pause("missing"), false);
  assert.equal(h.manager.resume("missing"), false);
  h.manager.stop("t");
});

test("setStreamSource hot-swaps the source and resets video dedupe without rewinding timestamps", async () => {
  const h = makeHarness({ processingMs: 5 });
  const first = { readyState: 2, currentTime: 3 };
  const second = { readyState: 2, currentTime: 3 };
  await h.manager.start("t", first, () => {});
  assert.equal(h.manager.stats("t").frames, 1);
  const ts1 = h.entry.lastTs;

  h.tickOnce(); // same first video frame
  assert.equal(h.manager.stats("t").frames, 1);
  assert.equal(h.manager.stats("t").skippedFrames, 1);

  assert.equal(h.manager.setSource("t", second), true);
  h.tickOnce(); // second source starts at currentTime 3 again, must be accepted
  assert.equal(h.manager.stats("t").frames, 2);
  assert.ok(h.entry.lastTs > ts1, "timestamps remain monotonic across source swap");
  assert.equal(h.manager.setSource("missing", second), false);
  h.manager.stop("t");
});

test("frame errors stop the stream, call onError and are kept in cached stats.lastError", async () => {
  let frame = 0;
  const h = makeHarness({
    detect: (_e, _s, _ts, clock) => {
      frame++;
      clock.advance(5);
      if (frame === 2) throw new MediaPipeError(ErrorCodes.INVALID_ARGUMENT, "bad frame");
      return { hands: [] };
    },
  });
  const errors = [];
  await h.manager.start("t", {}, () => {}, { onError: (e) => errors.push(e) });
  assert.equal(h.manager.stats("t").frames, 1);
  h.tickOnce();
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, ErrorCodes.INVALID_ARGUMENT);
  assert.equal(h.manager.isRunning("t"), false);
  assert.equal(h.manager.stop("t"), false);
  const stats = h.manager.stats("t");
  assert.equal(stats.frames, 1);
  assert.equal(stats.lastError.code, ErrorCodes.INVALID_ARGUMENT);
  assert.ok(stats.lastError instanceof MediaPipeError);
  assert.equal(stats.paused, false);
});

test("an onResult callback throw also stops the stream with a normalized error", async () => {
  const h = makeHarness({ processingMs: 5 });
  const errors = [];
  await h.manager.start(
    "t",
    {},
    () => {
      throw new Error("callback boom");
    },
    { onError: (e) => errors.push(e) },
  );
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, ErrorCodes.UNKNOWN);
  assert.match(errors[0].message, /onResult callback threw/);
  assert.equal(h.manager.isRunning("t"), false);
  assert.equal(h.manager.stats("t").lastError.code, ErrorCodes.UNKNOWN);
});

test("streamFrames yields FrameResult values, keeps only the latest unread result and cleans up on return()", async () => {
  const h = makeHarness({ processingMs: 7 });
  const it = h.manager.streamFrames("t", {});
  const first = await it.next();
  assert.equal(first.done, false);
  assert.deepEqual(first.value, {
    result: { hands: [] },
    timestampMs: 1,
    frameIndex: 0,
    processingMs: 7,
  });

  h.tickOnce(); // frame 1 pending
  h.tickOnce(); // frame 2 replaces frame 1 (skip 1)
  h.tickOnce(); // frame 3 replaces frame 2 (skip 2)
  assert.equal(h.manager.stats("t").frames, 4);
  assert.equal(h.manager.stats("t").skippedFrames, 2);

  const latest = await it.next();
  assert.equal(latest.value.frameIndex, 3);
  assert.ok(latest.value.timestampMs > first.value.timestampMs);

  const ret = await it.return();
  assert.deepEqual(ret, { done: true, value: undefined });
  assert.equal(h.manager.isRunning("t"), false);
  assert.deepEqual(await it.next(), { done: true, value: undefined });
  assert.equal(h.manager.stats("t").frames, 4);
});

test("streamFrames latestOnly:false buffers in order with a bounded queue and counts drops", async () => {
  const h = makeHarness({ processingMs: 5 });
  const it = h.manager.streamFrames("t", {}, { latestOnly: false });
  const first = await it.next();
  assert.equal(first.value.frameIndex, 0);
  for (let i = 0; i < MAX_ITERATOR_QUEUE + 6; i++) h.tickOnce();
  const stats = h.manager.stats("t");
  assert.equal(stats.frames, MAX_ITERATOR_QUEUE + 7);
  assert.equal(stats.skippedFrames, 6, "oldest queued results were dropped past the cap");
  const next = await it.next();
  assert.equal(next.value.frameIndex, 7);
  await it.return();
  assert.equal(h.manager.isRunning("t"), false);
});

test("streamFrames ends normally on signal abort, stopStream and for-await break", async () => {
  const h = makeHarness({ processingMs: 5 });
  const controller = new AbortController();
  const it = h.manager.streamFrames("t", {}, { signal: controller.signal });
  const first = await it.next();
  assert.equal(first.value.frameIndex, 0);
  const pending = it.next(); // no frame yet; waits for a tick
  controller.abort();
  assert.deepEqual(await pending, { done: true, value: undefined });
  assert.equal(h.manager.isRunning("t"), false);
  assert.equal(h.manager.stats("t").frames, 1);

  const stopped = h.manager.streamFrames("t", {});
  assert.equal((await stopped.next()).value.frameIndex, 0);
  const waiting = stopped.next();
  assert.equal(h.manager.stop("t"), true);
  assert.deepEqual(await waiting, { done: true, value: undefined });
  assert.deepEqual(await stopped.next(), { done: true, value: undefined });

  const seen = [];
  for await (const frame of h.manager.streamFrames("t", {})) {
    seen.push(frame.frameIndex);
    break;
  }
  assert.deepEqual(seen, [0]);
  assert.equal(h.manager.isRunning("t"), false);
});

test("streamFrames with a pre-aborted signal finishes without starting or requiring init", async () => {
  const h = makeHarness({ initialize: false });
  const it = h.manager.streamFrames("t", {}, { signal: AbortSignal.abort() });
  assert.deepEqual(await it.next(), { done: true, value: undefined });
  assert.equal(h.calls.lookedUp, 0);
  assert.equal(h.calls.prepared, 0);
  assert.equal(h.manager.stats("t"), null);
});

test("streamFrames rejects the first next() with MP_NOT_INITIALIZED when not initialized", async () => {
  const h = makeHarness({ initialize: false });
  const it = h.manager.streamFrames("t", {});
  await assertCode(it.next(), "MP_NOT_INITIALIZED");
  assert.deepEqual(await it.next(), { done: true, value: undefined });
  assert.equal(h.manager.isRunning("t"), false);
});

test("streamFrames rejects invalid options with MP_INVALID_ARGUMENT on first next()", async () => {
  const h = makeHarness();
  for (const bad of [{ maxFps: 0 }, { latestOnly: "yes" }, { signal: {} }, null]) {
    const it = h.manager.streamFrames("t", {}, bad);
    await assertCode(it.next(), "MP_INVALID_ARGUMENT");
  }
  assert.equal(h.calls.lookedUp, 0);
});

test("streamFrames shares the single-stream mutex with startStream in both directions", async () => {
  const h = makeHarness({ processingMs: 5 });
  await h.manager.start("t", {}, () => {});
  await assertCode(h.manager.streamFrames("t", {}).next(), "MP_STREAM_RUNNING");
  h.manager.stop("t");

  const it = h.manager.streamFrames("t", {});
  await it.next();
  await assertCode(h.manager.start("t", {}, () => {}), "MP_STREAM_RUNNING");
  assert.equal(h.manager.isRunning("t"), true);
  await it.return();
  assert.equal(h.manager.isRunning("t"), false);
});

test("streamFrames rejects next() with the frame error, cleans up and caches lastError in stats", async () => {
  let frame = 0;
  const h = makeHarness({
    detect: (_e, _s, _ts, clock) => {
      frame++;
      clock.advance(5);
      if (frame === 2) throw new MediaPipeError(ErrorCodes.STREAM_NOT_RUNNING, "broken frame");
      return { hands: [] };
    },
  });
  const it = h.manager.streamFrames("t", {});
  assert.equal((await it.next()).value.frameIndex, 0);
  const failing = it.next();
  h.tickOnce();
  await assertCode(failing, "MP_STREAM_NOT_RUNNING");
  assert.equal(h.manager.isRunning("t"), false);
  const stats = h.manager.stats("t");
  assert.equal(stats.frames, 1);
  assert.equal(stats.lastError.code, ErrorCodes.STREAM_NOT_RUNNING);
  assert.deepEqual(await it.next(), { done: true, value: undefined });
});

test("streamFrames can pause/resume through the shared stream controls", async () => {
  const h = makeHarness({ processingMs: 5 });
  const it = h.manager.streamFrames("t", {});
  assert.equal((await it.next()).value.frameIndex, 0);
  assert.equal(h.manager.pause("t"), true);
  assert.equal(h.manager.stats("t").paused, true);
  const waiting = it.next();
  assert.equal(h.manager.resume("t"), true);
  assert.equal((await waiting).value.frameIndex, 1);
  assert.equal(h.manager.setSource("t", { readyState: 2, currentTime: 2 }), true);
  await it.return();
});

test("stream ticks skip frames while updateEntry awaits setOptions and resume with the updated config", async () => {
  const h = makeHarness({ processingMs: 5 });
  h.entry.queue = createSerialQueue();
  let releaseSetOptions;
  const setOptionsGate = new Promise((resolve) => {
    releaseSetOptions = resolve;
  });
  const setOptionsCalls = [];
  h.entry.task = {
    setOptions(options) {
      setOptionsCalls.push(options);
      return setOptionsGate;
    },
  };

  const results = [];
  await h.manager.start("t", {}, (r) => results.push(r));
  assert.equal(h.calls.detect, 1);
  const framesBefore = h.manager.stats("t").frames;
  const skippedBefore = h.manager.stats("t").skippedFrames;
  const tsBefore = h.entry.lastTs;

  const updating = updateEntry(h.entry, { minHandDetectionConfidence: 0.3 });
  assert.equal(h.entry.queue.busy, true);
  await Promise.resolve();
  assert.deepEqual(setOptionsCalls, [{ minHandDetectionConfidence: 0.3 }]);

  h.tickOnce();
  assert.equal(h.calls.detect, 1, "tick must not call detectVideo while setOptions is pending");
  const skipped = h.manager.stats("t");
  assert.equal(skipped.frames, framesBefore);
  assert.equal(skipped.skippedFrames, skippedBefore + 1);
  assert.equal(skipped.lastError, null);
  assert.equal(skipped.fps, 1);
  assert.equal(h.entry.lastTs, tsBefore, "skipped ticks must not advance the timestamp");
  assert.equal(h.entry.config.minHandDetectionConfidence, undefined);
  assert.equal(h.manager.isRunning("t"), true, "the stream survives a busy tick");
  assert.equal(h.rafs.size, 1, "the next animation tick stays scheduled");

  releaseSetOptions();
  await updating;
  assert.equal(h.entry.queue.busy, false);
  assert.equal(h.entry.config.minHandDetectionConfidence, 0.3);

  h.tickOnce();
  assert.equal(h.calls.detect, 2, "the next tick runs inference once the queue is idle");
  const after = h.manager.stats("t");
  assert.equal(after.frames, framesBefore + 1);
  assert.equal(after.skippedFrames, skippedBefore + 1);
  assert.equal(after.lastError, null);
  assert.equal(results.length, 2);
  assert.ok(h.entry.lastTs > tsBefore, "timestamps advance again after the skip");
  h.manager.stop("t");
});

test("queued streamFrames ticks skip while an update is queued without ending the iteration", async () => {
  const h = makeHarness({ processingMs: 5 });
  h.entry.queue = createSerialQueue();
  let releaseSetOptions;
  const setOptionsGate = new Promise((resolve) => {
    releaseSetOptions = resolve;
  });
  h.entry.task = {
    setOptions() {
      return setOptionsGate;
    },
  };

  const it = h.manager.streamFrames("t", {});
  const first = await it.next();
  assert.equal(first.value.frameIndex, 0);
  assert.equal(h.calls.detect, 1);

  const updating = updateEntry(h.entry, { minHandDetectionConfidence: 0.3 });
  await Promise.resolve();
  h.tickOnce();
  assert.equal(h.calls.detect, 1, "no inference during a queued update");
  assert.equal(h.manager.stats("t").skippedFrames, 1);
  assert.equal(h.manager.isRunning("t"), true);

  releaseSetOptions();
  await updating;
  h.tickOnce();
  const second = await it.next();
  assert.equal(second.value.frameIndex, 1);
  assert.equal(h.calls.detect, 2);
  assert.equal(h.manager.stats("t").skippedFrames, 1);
  await it.return();
});
