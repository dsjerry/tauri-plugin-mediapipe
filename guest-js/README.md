# tauri-plugin-mediapipe

**MediaPipe hand landmarks & gesture recognition for [Tauri v2](https://v2.tauri.app) — WASM wiring, model distribution and task lifecycle already done.**

[English](https://www.npmjs.com/package/tauri-plugin-mediapipe) | [简体中文](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/guest-js/docs/README.zh-CN.md)

> **Status: pre-alpha (`0.1.0-alpha.1`).** Verified end to end on macOS (Apple Silicon, WKWebView): 21 landmarks per hand, 17–20 ms per static frame, ~65 fps on a video stream. Windows and Linux are **not yet tested**.

This npm package is the **JavaScript half** of the plugin. Tauri v2 plugins always ship as a pair, so you also need the Rust crate of the same name:

```bash
cargo add tauri-plugin-mediapipe
npm  install tauri-plugin-mediapipe@alpha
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

## API

| Export | Purpose |
|---|---|
| `init(options?)` | Boot the engine; `warmup` (default `true`) compiles shaders up front |
| `ensureModel(name)` | Ensure a model is cached locally, downloading if permitted |
| `downloadModel(name)` | Force a download; emits `mediapipe://model-progress` events |
| `createTask(kind, options?)` | Create a `hand_landmarker` / `gesture_recognizer` task |
| `processFrame(task, source)` | Single-frame inference on an `ImageBitmap` / `HTMLVideoElement` / `HTMLCanvasElement` |
| `startStream(task, source, cb)` | Per-frame inference on the latest available frame |
| `stopStream(task)` | Stop streaming for that task |
| `closeTask(task)` | Free the WASM graph |
| `dispose()` | Close every task and release the engine |

Types: `HandLandmarkerResult`, `GestureRecognizerResult`, `Task<K>`, `MediaPipeError`, `ErrorCodes`.

## Errors

Every rejection is a `MediaPipeError` with a stable `MP_`-prefixed `code`, so branch on the code instead of parsing messages. `toMediaPipeError(e)` normalizes anything else.

| Code | Meaning |
|---|---|
| `MP_NOT_INITIALIZED` | `init()` was not called |
| `MP_MODEL_MISSING` | Model not cached and no download requested |
| `MP_DOWNLOAD_NOT_ALLOWED` | Model not cached and `allow-download` is missing |
| `MP_MODEL_DOWNLOAD_FAILED` | Both sources failed |
| `MP_MODEL_CORRUPT` | SHA256 mismatch — delete the cached file, retry `ensureModel` |
| `MP_UNKNOWN_MODEL` | Not `hand_landmarker` / `gesture_recognizer` |
| `MP_TASK_NOT_FOUND` / `MP_TASK_CLOSED` | Unknown id / task already closed |
| `MP_ENGINE_INIT_FAILED` | GPU **and** CPU delegates both failed |

## Platform support

| Platform | WebView | Status |
|---|---|---|
| macOS | WKWebView | Verified — 17–20 ms per 640×480 frame, 65 fps stream |
| Windows | WebView2 | Not yet tested |
| Linux | WebKitGTK | Not yet tested; GPU delegate may be unavailable → CPU fallback |

## Notes

- **Inference only.** Camera capture is your app's job — `getUserMedia` is unreliable in WKWebView; capture in Rust (`nokhwa`) and feed frames into `processFrame` or a `<canvas>`.
- **Privacy.** No frame ever leaves the machine. The only network access is the optional model download.

Full documentation, architecture (ADR-0001: WASM in WebView), camera recipes and benchmarks: **[github.com/dsjerry/tauri-plugin-mediapipe](https://github.com/dsjerry/tauri-plugin-mediapipe)** · [中文文档](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/README.zh-CN.md)

## License

MIT © 2026 dsjerry. Depends on [MediaPipe Tasks Vision](https://github.com/google-ai-edge/mediapipe) (Apache-2.0). `.task` model files are distributed by Google under their own terms and are not bundled here.
