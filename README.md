# tauri-plugin-mediapipe

[![Status: pre-alpha](https://img.shields.io/badge/status-pre--alpha-orange)](./docs/adr-0001-engine-path.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

**MediaPipe hand landmarks & gesture recognition for [Tauri v2](https://v2.tauri.app) — with the WASM wiring, model distribution and task lifecycle done for you.**

[English](./README.md) | [简体中文](./README.zh-CN.md)

> **Status:** research phase done — engine path decided in [ADR-0001](./docs/adr-0001-engine-path.md) (WASM in WebView, ~9 ms/frame on Apple Silicon). The API below is the **planned contract** and is not implemented yet. Nothing to `npm install` yet; star / watch the repo if you are interested.

## Why

Running [MediaPipe](https://ai.google.dev/edge/mediapipe) inside a Tauri app today means solving the same problems every time:

1. The WASM runtime, `.task` model files, asset paths and bundling rules inside the WebView are all manual work.
2. Model files are 4–9 MB each. Committing them bloats the repo; pulling them from a CDN breaks offline use.
3. `getUserMedia` is unreliable in WKWebView on macOS, so "just open the camera in JS" is not a plan.
4. Everyone re-implements the same init / task lifecycle / result parsing glue.

This plugin packages that glue so the app side stays a few lines of TypeScript.

## Scope

| In v1 | Not in v1 |
|---|---|
| `hand_landmarker`, `gesture_recognizer` | Training or custom model conversion |
| Static image and video-stream modes | AI Edge LLM inference |
| Model download + SHA256 verification + local-first cache | A non-Tauri web build (use official `@mediapipe/tasks-vision`) |
| macOS / Windows / Linux | Camera capture — see [Camera](#camera) |

## Planned API

### 0. Install — two halves, one plugin

Like every Tauri v2 plugin this ships as a **Rust crate + an npm package with the same name**; you need both:

```bash
cargo add tauri-plugin-mediapipe        # Rust half: plugin entry, permissions, model download & cache
npm  install tauri-plugin-mediapipe     # JS half:   the API you call, plus the MediaPipe WASM engine
```

| Half | Owns |
|---|---|
| Rust crate | `tauri_plugin_mediapipe::init()`, capability permissions, downloading / SHA256-verifying / caching `.task` models in the app data dir |
| npm package | The TypeScript API below, task lifecycle, and — because the engine runs in the WebView (ADR-0001) — the `@mediapipe/tasks-vision` dependency itself |

The Rust half never touches frames; all inference happens in the WebView.

### Models — where they come from

`.task` model files are not bundled with either package. `ensureModel()` resolves them in this order:

1. **Local copy** already in the app's data directory → use it (works fully offline).
2. **This repo's GitHub Releases** ([releases page](https://github.com/dsjerry/tauri-plugin-mediapipe/releases)) — only if the `allow-download` permission is granted.
3. **Official MediaPipe model bucket** — fallback if the release asset is unavailable.

Every file is verified against a pinned SHA256 before it is written to disk; a mismatch yields `MP_MODEL_CORRUPT` and nothing is cached.

| Model | Size | SHA256 |
|---|---|---|
| `hand_landmarker` | 7.8 MB | `fbc2a30080c3c557093b5ddfc334698132eb341044ccee322ccf8bcf3607cde1` |
| `gesture_recognizer` | 8.0 MB | `97952348cf6a6a4915c2ea1496b4b37ebabc50cbbf80571435643c455f2b0482` |

To ship a fully offline app, pre-place the files in the data directory (or bundle them and skip `ensureModel`) — see [Privacy & offline](#privacy--offline).

### 1. Register the plugin (Rust)

```rust
fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_mediapipe::init())
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
```

And in `src-tauri/capabilities/default.json`:

```json
{
  "identifier": "default",
  "windows": ["main"],
  "permissions": [
    "mediapipe:allow-init",
    "mediapipe:allow-ensure-model",
    "mediapipe:allow-download",
    "mediapipe:allow-create-task",
    "mediapipe:allow-close-task",
    "mediapipe:allow-process-frame",
    "mediapipe:allow-stream"
  ]
}
```

`allow-download` is a separate permission: remove it and the plugin never touches the network.

### 2. Static image — 21 landmarks from a picture

```ts
import { init, ensureModel, createTask, processFrame, closeTask } from "tauri-plugin-mediapipe";

await init();                                   // must be called once, before anything else
await ensureModel("hand_landmarker");           // local copy first; downloads only if allowed

const task = await createTask("hand_landmarker", { numHands: 2, delegate: "GPU" });

const bitmap = await createImageBitmap(await fetch("/hand.jpg").then((r) => r.blob()));
const result = await processFrame(task.id, bitmap);

for (const hand of result.hands) {
  console.log(hand.handedness, hand.landmarks); // "Left" | "Right", 21 normalized {x, y, z} points
}

await closeTask(task.id);                       // frees the WASM graph; further calls → MP_TASK_CLOSED
```

### 3. Video stream — landmarks per frame via callback

```ts
import { startStream, stopStream, type HandResult } from "tauri-plugin-mediapipe";

const video = document.querySelector("video") as HTMLVideoElement; // fed by your capture pipeline

await startStream(task.id, video, (result: HandResult) => {
  drawSkeleton(result.hands[0]?.landmarks ?? []);  // runs on every processed frame
});

// later
await stopStream(task.id);
```

The stream keeps at most 2 frames in flight and drops the oldest when full, so a slow consumer never builds latency.

### 4. Gesture recognizer — "Thumb_Up", "Victory", …

```ts
import { createTask, processFrame, type GestureResult } from "tauri-plugin-mediapipe";

await ensureModel("gesture_recognizer");
const gesture = await createTask("gesture_recognizer", { numHands: 1 });

const result = await processFrame<GestureResult>(gesture.id, bitmap);
console.log(result.gestures[0]?.categoryName, result.gestures[0]?.score); // e.g. "Thumb_Up" 0.94
```

### Errors

Every rejection carries a stable code with the `MP_` prefix, so you can branch on it without parsing messages:

| Code | Meaning |
|---|---|
| `MP_NOT_INITIALIZED` | `init()` was not called |
| `MP_MODEL_MISSING` | Model not found locally and download not allowed / failed |
| `MP_MODEL_CORRUPT` | SHA256 mismatch — delete the cache and call `ensureModel` again |
| `MP_TASK_CLOSED` | The task was closed; create a new one |
| `MP_ENGINE_INIT_FAILED` | GPU delegate unavailable — retry with `delegate: "CPU"` |

## Platform notes (target)

| Platform | WebView | Notes |
|---|---|---|
| macOS | WKWebView | GPU delegate measured at ~9 ms/frame (Apple Silicon) — see ADR |
| Windows | WebView2 (Chromium) | Expected to be the most forgiving; not yet measured |
| Linux | WebKitGTK | GPU delegate may be unavailable; CPU + SIMD path to be validated |

## Camera

The plugin does **inference only**. Opening the camera is the app's job, and on macOS the usual web approach is the fragile one:

| Approach | How | Caveats |
|---|---|---|
| Front-end `getUserMedia` | `navigator.mediaDevices.getUserMedia({ video: true })` → `<video>` | Simplest, but unreliable in WKWebView |
| Rust-side capture | `nokhwa` (or similar) → send frames to the plugin | Reliable on macOS; needs `NSCameraUsageDescription` in `Info.plist` |

Rust-side capture, sketch:

```rust
// Cargo.toml: nokhwa = { version = "0.10", features = ["input-native"] }
let mut camera = nokhwa::Camera::new(
    nokhwa::utils::CameraIndex::Index(0),
    nokhwa::utils::RequestedFormat::new(nokhwa::utils::FrameFormat::MJPEG, nokhwa::utils::Resolution::new(640, 480)),
)?;
camera.open_stream()?;
loop {
    let frame = camera.frame()?;                  // decoded RGB
    app.emit("camera-frame", frame.rgb_bytes()); // or push via a Tauri Channel
}
```

On the JS side, turn each frame into an `ImageBitmap` and call `processFrame`, or keep the frames in a `<canvas>` and stream from it.

## Privacy & offline

- Inference runs **entirely on-device**. No frame ever leaves the machine.
- The only network access is the optional model download, guarded by `allow-download`. Remove that permission and the app is fully offline.
- To ship a fully offline app: bundle the `.task` files yourself and point `ensureModel` at them; the plugin verifies SHA256 either way.

## Development

```bash
spike/wasm-probe/      # Path A: @mediapipe/tasks-vision inside WKWebView   (chosen)
spike/sidecar-probe/   # Path B: Python sidecar                             (fallback)
```

See [`spike/README.md`](./spike/README.md) to reproduce the numbers. Architecture decisions live in [`docs/`](./docs).

**Roadmap:** M1 contract & skeleton → M2 engine (`hand_landmarker`) → M3 streaming & performance → M4 `gesture_recognizer` & lifecycle → M5 docs & release.

## License

MIT © 2026 dsjerry. Depends on [MediaPipe Tasks Vision](https://github.com/google-ai-edge/mediapipe) (Apache-2.0). The `.task` model files are distributed by Google under their own terms and are not bundled with this plugin.
