import test from "node:test";
import assert from "node:assert/strict";

import { PromiseCache } from "../dist/cache.js";

test("PromiseCache shares one in-flight load between concurrent callers", async () => {
  const cache = new PromiseCache();
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const loader = async () => {
    calls++;
    await gate;
    return new Uint8Array([1, 2, 3]);
  };

  const a = cache.load("hand_landmarker", loader);
  const b = cache.load("hand_landmarker", loader);
  assert.equal(a, b);
  assert.equal(calls, 1);
  assert.equal(cache.size, 1);

  release();
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra, rb);
  assert.deepEqual([...ra], [1, 2, 3]);
  assert.equal(calls, 1);

  // Subsequent loads reuse the resolved promise.
  assert.equal(cache.load("hand_landmarker", loader), a);
  assert.equal(calls, 1);
});

test("PromiseCache evicts a failed load so the next call retries", async () => {
  const cache = new PromiseCache();
  let calls = 0;
  const loader = async () => {
    calls++;
    if (calls === 1) throw new Error("ipc failed");
    return "ok";
  };

  await assert.rejects(cache.load("gesture_recognizer", loader), /ipc failed/);
  assert.equal(cache.size, 0);
  assert.equal(await cache.load("gesture_recognizer", loader), "ok");
  assert.equal(calls, 2);
});

test("PromiseCache delete/clear drop cached promises", async () => {
  const cache = new PromiseCache();
  let calls = 0;
  const loader = async () => ++calls;

  await cache.load("a", loader);
  cache.delete("a");
  assert.equal(cache.size, 0);
  assert.equal(await cache.load("a", loader), 2);

  await cache.load("b", loader);
  cache.clear();
  assert.equal(cache.size, 0);
  assert.equal(await cache.load("b", loader), 4);
});

test("a forgotten in-flight load does not mask a fresh request", async () => {
  const cache = new PromiseCache();
  let calls = 0;
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const loader = async () => {
    const n = ++calls;
    if (n === 1) await firstGate;
    return n;
  };

  const first = cache.load("x", loader);
  cache.delete("x");
  const second = cache.load("x", loader);
  assert.notEqual(first, second);
  releaseFirst();
  assert.equal(await first, 1);
  assert.equal(await second, 2);
});
