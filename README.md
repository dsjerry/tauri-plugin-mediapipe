# tauri-plugin-mediapipe

[![Status: release candidate](https://img.shields.io/badge/status-release--candidate-orange)](./docs/releasing.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

**MediaPipe hand landmarks & gesture recognition for [Tauri v2](https://v2.tauri.app) — with the WASM wiring, model distribution and task lifecycle done for you.**

[English](./README.md) | [简体中文](./README.zh-CN.md)

> **Status: release candidate (`1.0.0-rc.1`).** `1.0.0-rc.1` is published to [crates.io](https://crates.io/crates/tauri-plugin-mediapipe) and to npm under the **`next`** dist-tag; `latest` still points at `0.1.0-alpha.3`. Release notes: [CHANGELOG.md](./CHANGELOG.md) · frozen API surface: [docs/api-stability.md](./docs/api-stability.md) · release process: [docs/releasing.md](./docs/releasing.md). Implemented end to end and verified on macOS (Apple Silicon, WKWebView): 21 landmarks per hand, 17–20 ms per static frame, 65 fps on a video stream. **Windows is verified** by the CI acceptance probe on `windows-latest` (WebView2, CPU delegate): 21 landmarks, correct gesture and lifecycle error codes (see [docs/e2e-probe.md](./docs/e2e-probe.md)). **Linux is not verified yet** — the probe runs there but WebKitGTK has no WebGL context in a headless CI runner, so inference cannot start. Architecture: [ADR-0001](./docs/adr-0001-engine-path.md) (WASM in WebView).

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
| Model download + SHA256 verification + local-first cache; inspect/remove cached models | A non-Tauri web build (use official `@mediapipe/tasks-vision`) |
| macOS / Windows / Linux | Camera capture — see [Camera](#camera) |

## API

### 0. Install — two halves, one plugin

Like every Tauri v2 plugin this ships as a **Rust crate + an npm package with the same name**; you need both:

```bash
cargo add tauri-plugin-mediapipe                # Rust half: plugin entry, permissions, model download & cache
npm  install tauri-plugin-mediapipe@alpha       # JS half:   the API you call, plus the MediaPipe WASM engine

# the 1.0.0-rc.1 release candidate (published under the `next` dist-tag):
cargo add tauri-plugin-mediapipe --version 1.0.0-rc.1
npm  install tauri-plugin-mediapipe@next

# or track main instead of the published alpha:
cargo add --git https://github.com/dsjerry/tauri-plugin-mediapipe tauri-plugin-mediapipe
npm  install git+https://github.com/dsjerry/tauri-plugin-mediapipe.git
```

**One dev-server note (Vite):** the package locates its WASM runtime relative to its own module, which dependency pre-bundling would break. Add this to `vite.config.ts` for `tauri dev`; production builds need nothing.

```ts
export default defineConfig({ optimizeDeps: { exclude: ["tauri-plugin-mediapipe"] } });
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

Verification results are cached **per process**: a file whose on-disk state is unchanged (size, modification time, inode/change time) is hashed at most once per run, so repeated `ensureModel` / `createTask` calls do not re-hash 8 MB. The cache is not persisted, so a cold start re-verifies each cached model once (~4 ms per 8 MB model) — the digest is still checked on every process launch.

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
  "permissions": ["core:default", "mediapipe:default", "mediapipe:allow-download"]
}
```

`mediapipe:default` grants everything that stays on disk (init, local model lookup, reading, listing and removing cached models). `allow-download` is the only permission that lets the plugin touch the network — remove it and the app is fully offline. Task creation, inference and streams run inside the WebView and need no permission.

### 2. Static image — 21 landmarks from a picture

```ts
import { init, ensureModel, createTask, processFrame, closeTask } from "tauri-plugin-mediapipe";

await init();                                   // once, before anything else
await ensureModel("hand_landmarker");           // local copy first; downloads only if allowed

const task = await createTask("hand_landmarker", {
  numHands: 2,
  delegate: "GPU",
  minHandDetectionConfidence: 0.5,   // optional MediaPipe thresholds
  minHandPresenceConfidence: 0.5,
  minTrackingConfidence: 0.5,
});
// GPU → CPU fallback is automatic; `task.delegate` tells you what you got.
// First creation compiles shaders (several seconds cold, ~150 ms afterwards).

const bitmap = await createImageBitmap(await fetch("/hand.jpg").then((r) => r.blob()));
const result = await processFrame(task, bitmap);   // pass the Task, not task.id, for a typed result

for (const hand of result.hands) {
  console.log(hand.handedness, hand.landmarks);    // "Left" | "Right", 21 normalized {x, y, z} points
}

await closeTask(task);                            // frees the WASM graph; later calls → MP_TASK_CLOSED
```

### 3. Video stream — landmarks per frame via callback

```ts
import { startStream, stopStream } from "tauri-plugin-mediapipe";

const video = document.querySelector("video") as HTMLVideoElement; // fed by your capture pipeline

await startStream(task, video, (result) => {
  drawSkeleton(result.hands[0]?.landmarks ?? []);   // runs for every processed frame
});

stopStream(task);                                   // returns false if nothing was running
```

The stream processes only the latest frame on each animation tick — nothing is queued, so a slow consumer never builds latency. Pass a `<canvas>`/`ImageBitmap` instead of a `<video>` for non-camera sources.

### 4. Gesture recognizer — "Open_Palm", "Victory", "Thumb_Up", …

```ts
import { ensureModel, createTask, processFrame } from "tauri-plugin-mediapipe";

await ensureModel("gesture_recognizer");
const gesture = await createTask("gesture_recognizer", { numHands: 1 });

const result = await processFrame(gesture, bitmap);
console.log(result.gestures[0]?.categoryName, result.gestures[0]?.score); // e.g. "Open_Palm" 0.65
```

Several tasks (hand + gesture, or two of the same kind) can live at once; `dispose()` closes all of them on exit.

### 5. Model cache — inspect, force-download, remove

```ts
import { init, listModels, downloadModel, removeModel, ensureModel } from "tauri-plugin-mediapipe";

const info = await init();
console.log(info.modelsDir, info.cached);          // absolute cache dir + verified model names

const models = await listModels();                 // manifest + cache state
// [{ name, file, sha256, expectedSize, cached, actualSize, path, error }, …]

await removeModel("gesture_recognizer");           // disk only; useful after MP_MODEL_CORRUPT
await ensureModel("gesture_recognizer");           // downloads it again if allowed

await downloadModel("hand_landmarker", {
  onProgress: ({ received, total }) => console.log(received, total),
});                                                // force re-download (needs allow-download)
```

`ensureModel` self-heals a corrupt cache: when downloads are allowed it removes the bad file and fetches it again instead of failing. `listModels().error` distinguishes `MP_MODEL_MISSING` from `MP_MODEL_CORRUPT`.

### Errors

Every rejection carries a stable code with the `MP_` prefix, so you can branch on it without parsing messages:

| Code | Meaning |
|---|---|
| `MP_NOT_INITIALIZED` | `init()` was not called |
| `MP_INIT_FAILED` | `init()` could not reach the Rust half or resolve the WASM runtime; safe to retry |
| `MP_PERMISSION_DENIED` | A Tauri capability/permission rejected the command |
| `MP_MODEL_MISSING` | Model not cached and download was not requested |
| `MP_DOWNLOAD_NOT_ALLOWED` | Model not cached and the `allow-download` permission is missing |
| `MP_MODEL_DOWNLOAD_FAILED` | Every source failed (repo release, then official bucket) |
| `MP_MODEL_CORRUPT` | Size or SHA256 mismatch — `ensureModel` re-downloads when allowed, or remove the file yourself |
| `MP_UNKNOWN_MODEL` | Not one of `hand_landmarker` / `gesture_recognizer` |
| `MP_TASK_NOT_FOUND` / `MP_TASK_CLOSED` | Unknown id / task already closed |
| `MP_STREAM_RUNNING` | `processFrame` while that task is streaming, or a second stream for the same task |
| `MP_STREAM_NOT_RUNNING` | Internal VIDEO-mode mismatch (not a stream pause) |
| `MP_INVALID_ARGUMENT` | `numHands`, `delegate` or a confidence threshold is out of range |
| `MP_ENGINE_INIT_FAILED` | GPU **and** CPU delegates both failed to start |
| `MP_IO` / `MP_UNKNOWN` | Filesystem failure / anything not normalized above |

All rejections are `MediaPipeError` instances with `.code`; `toMediaPipeError(e)` normalizes anything else.

## Platform notes

| Platform | WebView | Notes |
|---|---|---|
| macOS | WKWebView | **Verified** — 17–20 ms per 640×480 static frame, 65 fps stream, Apple Silicon |
| Windows | WebView2 (Chromium) | **Verified in CI** — the acceptance probe passes on `windows-latest` (CPU delegate, ~74 ms per frame, ~14 fps on a shared runner) |
| Linux | WebKitGTK | **Not yet verified.** The package ships both SIMD and no-SIMD WASM builds, so a WebView without WebAssembly SIMD still starts (GPU may fall back to CPU). The CI probe runs under Xvfb with the CPU delegate and currently fails: WebKitGTK in a headless runner has no WebGL context (`GLctx.activeTexture`), which MediaPipe still touches even on the CPU delegate |

Platform claims are backed by the acceptance probe in [`examples/hand-demo`](./examples/hand-demo) — see [docs/e2e-probe.md](./docs/e2e-probe.md) for what it covers, how to run it yourself, and what is still unverified.

The npm package contains both `vision_wasm_internal.*` and `vision_wasm_nosimd_internal.*`; `init()` probes WebAssembly SIMD and points MediaPipe at the matching build. Pass `{ wasmBasePath }` if you serve the runtime from your own CDN instead of the copy inside the package.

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
- `removeModel()` deletes only the cached model file; it never touches frames or logs.

## Development

```bash
cargo test                                   # Rust half
cd guest-js && npm install && npm test       # build + unit tests (WASM copy included)
cd examples/hand-demo && npm install
npm run tauri dev                            # interactive demo: image → stream → gesture
MP_PROBE=1 npm run tauri dev                 # automated acceptance run; ends with PROBE_RESULT PASS/FAIL
MP_PROBE=1 MP_PROBE_MODELS=1 npm run tauri dev  # also delete+re-download a model (needs network)

node examples/hand-demo/scripts/run-probe.mjs   # the same acceptance run as one command
```

`run-probe.mjs` is the entry point CI uses too: it installs, builds, runs the probe and turns the `PROBE_RESULT` line into an exit code (0 = PASS, 1 = FAIL, 2 = harness error, 3 = model/engine unavailable). On Linux it wraps the app in `xvfb-run` + `dbus-run-session` automatically. Full details: [docs/e2e-probe.md](./docs/e2e-probe.md).

The example links both halves from the repo (`path` / `file:`), so nothing needs publishing first. Decision records live in [`docs/`](./docs); the engine-path probes behind them in [`spike/`](./spike/README.md).

## License

MIT © 2026 dsjerry. Depends on [MediaPipe Tasks Vision](https://github.com/google-ai-edge/mediapipe) (Apache-2.0). The `.task` model files are distributed by Google under their own terms and are not bundled with this plugin.
