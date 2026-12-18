import test from "node:test";
import assert from "node:assert/strict";

import {
  filesetAt,
  resetWasmSimdCache,
  resolveFileset,
  supportsWasmSimd,
} from "../dist/wasm.js";

test("filesetAt builds SIMD and no-SIMD URLs", () => {
  assert.deepEqual(filesetAt("https://example.test/wasm", "simd"), {
    wasmLoaderPath: "https://example.test/wasm/vision_wasm_internal.js",
    wasmBinaryPath: "https://example.test/wasm/vision_wasm_internal.wasm",
  });
  assert.deepEqual(filesetAt("https://example.test/wasm", "nosimd"), {
    wasmLoaderPath: "https://example.test/wasm/vision_wasm_nosimd_internal.js",
    wasmBinaryPath: "https://example.test/wasm/vision_wasm_nosimd_internal.wasm",
  });
});

test("filesetAt normalizes trailing slashes", () => {
  assert.equal(
    filesetAt("https://example.test/wasm///", "simd").wasmBinaryPath,
    "https://example.test/wasm/vision_wasm_internal.wasm",
  );
});

test("supportsWasmSimd resolves to a boolean and matches resolveFileset", async () => {
  const simd = await supportsWasmSimd();
  assert.equal(typeof simd, "boolean");
  const fileset = await resolveFileset();
  assert.ok(fileset.wasmLoaderPath.endsWith(simd ? "vision_wasm_internal.js" : "vision_wasm_nosimd_internal.js"));
  assert.ok(fileset.wasmBinaryPath.endsWith(simd ? "vision_wasm_internal.wasm" : "vision_wasm_nosimd_internal.wasm"));
});

test("resolveFileset honours wasmBasePath and the detected variant", async () => {
  const simd = await supportsWasmSimd();
  const fileset = await resolveFileset("https://cdn.test/vision/");
  const expected = simd ? "vision_wasm_internal" : "vision_wasm_nosimd_internal";
  assert.equal(fileset.wasmLoaderPath, `https://cdn.test/vision/${expected}.js`);
  assert.equal(fileset.wasmBinaryPath, `https://cdn.test/vision/${expected}.wasm`);
});

test("supportsWasmSimd caches the probe result across calls", async () => {
  const originalValidate = WebAssembly.validate;
  const originalInstantiate = WebAssembly.instantiate;
  let validateCalls = 0;
  let instantiateCalls = 0;
  WebAssembly.validate = (bytes) => {
    validateCalls++;
    return originalValidate.call(WebAssembly, bytes);
  };
  WebAssembly.instantiate = (...args) => {
    instantiateCalls++;
    return originalInstantiate.apply(WebAssembly, args);
  };
  resetWasmSimdCache();
  try {
    const first = await supportsWasmSimd();
    const second = await supportsWasmSimd();
    const third = await Promise.all([supportsWasmSimd(), resolveFileset().then(() => supportsWasmSimd())]).then(
      ([a, b]) => (a === b ? a : Symbol("mismatch")),
    );
    assert.equal(typeof first, "boolean");
    assert.equal(first, second);
    assert.equal(second, third);
    assert.equal(validateCalls, 1, "the SIMD probe must run once");
    assert.equal(instantiateCalls, 0, "validate() replaces instantiate() when available");
  } finally {
    WebAssembly.validate = originalValidate;
    WebAssembly.instantiate = originalInstantiate;
    resetWasmSimdCache();
  }
});
