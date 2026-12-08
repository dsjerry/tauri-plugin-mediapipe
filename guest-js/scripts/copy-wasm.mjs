// Build step: place the MediaPipe WASM runtime next to dist/index.js so that
// `new URL("./wasm/…", import.meta.url)` in the compiled output resolves to it.
// Both builds are shipped: the SIMD one is used when the WebView supports it,
// the no-SIMD one keeps older WebKitGTK/WebView releases working.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, "..", "node_modules", "@mediapipe", "tasks-vision", "wasm");
const dst = join(here, "..", "dist", "wasm");

const files = [
  "vision_wasm_internal.js",
  "vision_wasm_internal.wasm",
  "vision_wasm_nosimd_internal.js",
  "vision_wasm_nosimd_internal.wasm",
];

mkdirSync(dst, { recursive: true });
for (const f of files) {
  const from = join(src, f);
  if (!existsSync(from)) {
    console.error(`missing ${from}; run npm install before npm run build`);
    process.exit(1);
  }
  copyFileSync(from, join(dst, f));
  console.log(`copied ${f} -> dist/wasm/`);
}
