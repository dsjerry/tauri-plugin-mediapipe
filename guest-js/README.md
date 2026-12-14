# tauri-plugin-mediapipe

**MediaPipe hand landmarks & gesture recognition for [Tauri v2](https://v2.tauri.app) — WASM wiring, model distribution and task lifecycle already done.**

[English](https://www.npmjs.com/package/tauri-plugin-mediapipe) | [简体中文](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/guest-js/docs/README.zh-CN.md)

> **Status: release candidate (`1.0.0-rc.1`, published under the npm `next` dist-tag).** Verified end to end on macOS (Apple Silicon, WKWebView): 21 landmarks per hand, 17–20 ms per static frame, ~65 fps on a video stream. **Windows is verified** by the CI acceptance probe on `windows-latest` (WebView2, CPU delegate). **Linux is not verified yet** — WebKitGTK has no WebGL context in a headless CI runner, so inference cannot start.

This npm package is the **JavaScript half** of the plugin. Tauri v2 plugins always ship as a pair, so you also need the Rust crate of the same name:

```bash
cargo add tauri-plugin-mediapipe
npm  install tauri-plugin-mediapipe@alpha

# the 1.0.0-rc.1 release candidate (published under the `next` dist-tag):
cargo add tauri-plugin-mediapipe --version 1.0.0-rc.1
npm  install tauri-plugin-mediapipe@next
```

| Half | Owns |
|---|---|
| Rust crate (`tauri-plugin-mediapipe`) | `tauri_plugin_mediapipe::init()`, capability permissions, downloading / SHA256-verifying / caching `.task` models in the app data dir |
| this npm package | The TypeScript API below, task lifecycle, and — because the engine runs in the WebView — the `@mediapipe/tasks-vision` dependency and its WASM runtime |

The Rust half never touches frames. All inference happens in the WebView, on-device.

## Setup

### 1. Vite config (dev only)

The package resolves its WASM runtime relative to its own module, which dependency pre-bundling would break:

```ts
// vite.config.ts
export default defineConfig({ optimizeDeps: { exclude: ["tauri-plugin-mediapipe"] } });
```

Production builds need nothing extra.

### 2. Register the plugin (Rust)

```rust
fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_mediapipe::init())
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
```

### 3. Grant permissions

```json
// src-tauri/capabilities/default.json
{
  "identifier": "default",
  "windows": ["main"],
  "permissions": ["core:default", "mediapipe:default", "mediapipe:allow-download"]
}
```

`mediapipe:default` covers everything that stays on disk (init, cached-model lookup, reading models). `mediapipe:allow-download` is the **only** permission that lets the plugin touch the network — drop it and the app is fully offline. Inference and streams need no permission.

### 4. Models

`.task` files are not bundled (4–9 MB each). `ensureModel()` resolves them in order:

1. **Local copy** in the app data dir → used as-is, works offline.
2. **This repo's GitHub Releases** — only with `allow-download`.
3. **Official MediaPipe bucket** — fallback.

Every file is SHA256-verified before being written; a mismatch fails with `MP_MODEL_CORRUPT` and caches nothing. Full model table: [repository README](https://github.com/dsjerry/tauri-plugin-mediapipe#models--where-they-come-from).

## Quick start

### Static image → 21 landmarks

```ts
import { init, ensureModel, createTask, processFrame, closeTask } from "tauri-plugin-mediapipe";

await init();                            // once, before anything else
await ensureModel("hand_landmarker");    // local copy first; downloads only if allowed

const task = await createTask("hand_landmarker", { numHands: 2, delegate: "GPU" });
// GPU → CPU fallback is automatic; task.delegate reports what you actually got.
// First creation compiles shaders (seconds when cold, ~150 ms afterwards).

const bitmap = await createImageBitmap(await fetch("/hand.jpg").then((r) => r.blob()));
const result = await processFrame(task, bitmap);   // pass the Task, not task.id, for typed results

for (const hand of result.hands) {
  console.log(hand.handedness, hand.landmarks);    // "Left" | "Right" + 21 normalized {x, y, z}
}

await closeTask(task);                             // later calls reject with MP_TASK_CLOSED
```

### Video stream → per-frame callback

```ts
import { startStream, stopStream } from "tauri-plugin-mediapipe";

const video = document.querySelector("video") as HTMLVideoElement; // fed by your capture pipeline

await startStream(task, video, (result) => {
  drawSkeleton(result.hands[0]?.landmarks ?? []);  // once per processed frame
});

stopStream(task);                                  // false if nothing was running
```

Only the latest frame is processed on each animation tick — nothing is queued, so a slow consumer never accumulates latency. Pass a `<canvas>` or `ImageBitmap` instead of a `<video>` for non-camera sources.

### Gestures → "Open_Palm", "Victory", "Thumb_Up", …

```ts
const gesture = await createTask("gesture_recognizer", { numHands: 1 });
const result = await processFrame(gesture, bitmap);

console.log(result.gestures[0]?.categoryName, result.gestures[0]?.score); // "Open_Palm" 0.65
```

Several tasks may live at once (hand + gesture, or two of a kind). `dispose()` closes all of them at shutdown.

### Model cache → inspect, force-download, remove

```ts
import { init, listModels, downloadModel, removeModel, ensureModel } from "tauri-plugin-mediapipe";

const info = await init();
console.log(info.modelsDir, info.cached);        // cache dir + verified model names

const models = await listModels();               // manifest + cache state
// [{ name, file, sha256, expectedSize, cached, actualSize, path, error }, …]

await removeModel("gesture_recognizer");         // disk only
await ensureModel("gesture_recognizer");         // downloads again if permitted

await downloadModel("hand_landmarker", {
  onProgress: ({ received, total }) => console.log(received, total),
});                                              // force re-download
```

`ensureModel` self-heals a corrupt cache when downloads are allowed. `listModels().error` tells `MP_MODEL_MISSING` from `MP_MODEL_CORRUPT`.

## API

| Export | Purpose |
|---|---|
| `init(options?)` | Boot the engine and resolve the WASM runtime; retryable on failure |
| `ensureModel(name, opts?)` | Ensure a model is cached, downloading if permitted; self-heals a corrupt cache |
| `downloadModel(name, opts?)` | Force a download; emits `mediapipe://model-progress` events |
| `listModels()` | Manifest + cache status for every known model (disk only) |
| `removeModel(name)` | Delete a cached model file (disk only) |
| `createTask(kind, options?)` | Create a `hand_landmarker` / `gesture_recognizer` task |
| `processFrame(task, source)` | Single-frame inference on an `ImageBitmap` / `HTMLVideoElement` / `HTMLCanvasElement` |
| `startStream(task, source, cb)` | Per-frame inference on the latest available frame |
| `stopStream(task)` | Stop streaming for that task |
| `closeTask(task)` | Free the WASM graph |
| `dispose()` | Close every task and release the engine |

`createTask` options: `numHands`, `delegate`, `minHandDetectionConfidence`, `minHandPresenceConfidence`, `minTrackingConfidence`, `warmup` (default `true`), `cacheModelBytes` (default `true`).

Types: `HandResult`, `GestureResult`, `Task<K>`, `ModelEntry`, `InitInfo`, `MediaPipeError`, `ErrorCodes`.

## Errors

Every rejection is a `MediaPipeError` with a stable `MP_`-prefixed `code`, so branch on the code instead of parsing messages. `toMediaPipeError(e)` normalizes anything else.

| Code | Meaning |
|---|---|
| `MP_NOT_INITIALIZED` | `init()` was not called |
| `MP_INIT_FAILED` | `init()` could not reach the Rust half or resolve the WASM runtime; retry is safe |
| `MP_PERMISSION_DENIED` | A Tauri capability/permission rejected the command |
| `MP_MODEL_MISSING` | Model not cached and no download requested |
| `MP_DOWNLOAD_NOT_ALLOWED` | Model not cached and `allow-download` is missing |
| `MP_MODEL_DOWNLOAD_FAILED` | Both sources failed |
| `MP_MODEL_CORRUPT` | Size or SHA256 mismatch — `ensureModel` re-downloads when allowed |
| `MP_UNKNOWN_MODEL` | Not `hand_landmarker` / `gesture_recognizer` |
| `MP_TASK_NOT_FOUND` / `MP_TASK_CLOSED` | Unknown id / task already closed |
| `MP_STREAM_RUNNING` | `processFrame` while streaming, or a second stream for the same task |
| `MP_INVALID_ARGUMENT` | `numHands`, `delegate` or a confidence threshold is out of range |
| `MP_ENGINE_INIT_FAILED` | GPU **and** CPU delegates both failed |

## Platform support

| Platform | WebView | Status |
|---|---|---|
| macOS | WKWebView | Verified — 17–20 ms per 640×480 frame, 65 fps stream |
| Windows | WebView2 | Not yet tested |
| Linux | WebKitGTK | Not yet tested; SIMD and no-SIMD WASM builds are both shipped, so older WebViews still start (GPU may fall back to CPU) |

## Notes

- **Inference only.** Camera capture is your app's job — `getUserMedia` is unreliable in WKWebView; capture in Rust (`nokhwa`) and feed frames into `processFrame` or a `<canvas>`.
- **Privacy.** No frame ever leaves the machine. The only network access is the optional model download.
- **WASM runtime.** `init()` probes WebAssembly SIMD and picks `vision_wasm_internal.*` or `vision_wasm_nosimd_internal.*`; both ship in the package. Use `{ wasmBasePath }` to serve them yourself.

Full documentation, architecture (ADR-0001: WASM in WebView), camera recipes and benchmarks: **[github.com/dsjerry/tauri-plugin-mediapipe](https://github.com/dsjerry/tauri-plugin-mediapipe)** · [中文文档](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/README.zh-CN.md)

## License

MIT © 2026 dsjerry. Depends on [MediaPipe Tasks Vision](https://github.com/google-ai-edge/mediapipe) (Apache-2.0). `.task` model files are distributed by Google under their own terms and are not bundled here.
