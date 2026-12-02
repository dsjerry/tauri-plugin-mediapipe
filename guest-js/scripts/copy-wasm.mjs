// Build step: place the MediaPipe WASM runtime next to dist/index.js so that
// `new URL("./wasm/…", import.meta.url)` in the compiled output resolves to it.
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, "..", "node_modules", "@mediapipe", "tasks-vision", "wasm");
const dst = join(here, "..", "dist", "wasm");

mkdirSync(dst, { recursive: true });
for (const f of ["vision_wasm_internal.js", "vision_wasm_internal.wasm"]) {
  copyFileSync(join(src, f), join(dst, f));
  console.log(`copied ${f} -> dist/wasm/`);
}
