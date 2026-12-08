import test from "node:test";
import assert from "node:assert/strict";

import { filesetAt, resolveFileset, supportsWasmSimd } from "../dist/wasm.js";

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
