/**
 * Locating the MediaPipe WASM runtime.
 *
 * The package ships both builds that `@mediapipe/tasks-vision` publishes:
 * `vision_wasm_internal.*` (WebAssembly SIMD) and
 * `vision_wasm_nosimd_internal.*` (older WebViews without SIMD, e.g. some
 * WebKitGTK builds). `FilesetResolver.forVisionTasks()` does the same probe,
 * but we keep explicit `new URL()` references so Vite/rollup see all four
 * files and emit them into the production bundle.
 */

export interface Fileset {
  wasmLoaderPath: string;
  wasmBinaryPath: string;
}

export type WasmVariant = "simd" | "nosimd";

/** The exact SIMD feature probe used by `@mediapipe/tasks-vision`. */
const SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253,
  15, 253, 98, 11,
]);

function simdFileset(): Fileset {
  return {
    wasmLoaderPath: new URL("./wasm/vision_wasm_internal.js", import.meta.url).href,
    wasmBinaryPath: new URL("./wasm/vision_wasm_internal.wasm", import.meta.url).href,
  };
}

function nosimdFileset(): Fileset {
  return {
    wasmLoaderPath: new URL("./wasm/vision_wasm_nosimd_internal.js", import.meta.url).href,
    wasmBinaryPath: new URL("./wasm/vision_wasm_nosimd_internal.wasm", import.meta.url).href,
  };
}

let simdSupport: Promise<boolean> | null = null;

async function detectWasmSimd(): Promise<boolean> {
  if (typeof WebAssembly === "undefined") return false;
  // `validate()` checks the probe without compiling/instantiating it.
  if (typeof WebAssembly.validate === "function") {
    try {
      return WebAssembly.validate(SIMD_PROBE);
    } catch {
      /* fall through to instantiate */
    }
  }
  if (typeof WebAssembly.instantiate !== "function") return false;
  try {
    await WebAssembly.instantiate(SIMD_PROBE);
    return true;
  } catch {
    return false;
  }
}

/** True when the WebView can instantiate the SIMD probe module (cached per process). */
export function supportsWasmSimd(): Promise<boolean> {
  if (!simdSupport) simdSupport = detectWasmSimd().catch(() => false);
  return simdSupport;
}

/** Drops the cached SIMD probe result; intended for tests. */
export function resetWasmSimdCache(): void {
  simdSupport = null;
}

/**
 * Fileset for a caller-provided base URL (the `wasmBasePath` option). Trailing
 * slashes are normalized so `https://host/wasm/` and `https://host/wasm` match.
 */
export function filesetAt(base: string, variant: WasmVariant): Fileset {
  const dir = base.replace(/\/+$/, "");
  const name = variant === "simd" ? "vision_wasm_internal" : "vision_wasm_nosimd_internal";
  return {
    wasmLoaderPath: `${dir}/${name}.js`,
    wasmBinaryPath: `${dir}/${name}.wasm`,
  };
}

/** Picks the SIMD build when available, otherwise the no-SIMD build. */
export async function resolveFileset(wasmBasePath?: string): Promise<Fileset> {
  const variant: WasmVariant = (await supportsWasmSimd()) ? "simd" : "nosimd";
  if (wasmBasePath) return filesetAt(wasmBasePath, variant);
  return variant === "simd" ? simdFileset() : nosimdFileset();
}
