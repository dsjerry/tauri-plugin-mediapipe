# tauri-plugin-mediapipe

**MediaPipe vision tasks for [Tauri v2](https://v2.tauri.app) — hand landmarks, gesture recognition, pose landmarks and face detection/landmarks, with WASM wiring, model distribution and task lifecycle already done.**

[English](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/guest-js/README.md) | [简体中文](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/guest-js/docs/README.zh-CN.md)

> **Status: release candidate `1.0.0-rc.2`, published under the npm `next` dist-tag.** `latest` is still `0.1.0-alpha.3`, which lacks the model-management API (`listModels`, `removeModel`, `downloadModel`, self-healing `ensureModel`) — install `@next` for the API documented here. Verified on macOS (GPU delegate: ~11 ms per 640×480 frame, ~55 fps stream) and Windows CI (WebView2, CPU delegate); Linux is not verified yet (its E2E probe is an experimental, non-blocking CI job because headless WebKitGTK has no WebGL context). Docs: [repository README](https://github.com/dsjerry/tauri-plugin-mediapipe#readme) · [API stability](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/docs/api-stability.md) · [Migration 0.1.0-alpha.3 → 1.0](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/docs/migration-0.1.0-alpha.3-to-1.0.md) · [CHANGELOG](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/CHANGELOG.md).

This npm package is the **JavaScript half** of the plugin. Tauri v2 plugins ship as a pair, so you also need the same-version Rust crate:

```bash
cargo add tauri-plugin-mediapipe --version 1.0.0-rc.2
npm install tauri-plugin-mediapipe@next
```

`@alpha` currently resolves to `0.1.0-alpha.3`, which lacks `listModels`/`removeModel`/`downloadModel`. The Rust crate and npm package must come from the same version. There is no working `npm install git+…` path for tracking `main` (no root `package.json`, `guest-js/dist` is gitignored) — build a tarball locally (`cd guest-js && npm ci && npm run build && npm pack`) instead.

| Half | Owns |
|---|---|
| Rust crate (`tauri-plugin-mediapipe`) | `tauri_plugin_mediapipe::init()`, capability permissions, model download / SHA256 verification / cache in the app data dir |
| this npm package | TypeScript API, task lifecycle, and the `@mediapipe/tasks-vision` engine + WASM runtime that runs in the WebView |

The Rust half never touches frames. All inference happens on-device in the WebView.

## Setup

### 1. Vite config (dev only)

The package resolves its WASM runtime relative to its own module, which dependency pre-bundling would break:

```ts
// vite.config.ts
export default defineConfig({ optimizeDeps: { exclude: ["tauri-plugin-mediapipe"] } });
```

Production builds need nothing extra.

### 2. Register the plugin (Rust) and grant permissions

```rust
fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_mediapipe::init())
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
```

```json
// src-tauri/capabilities/default.json
{
  "identifier": "default",
  "windows": ["main"],
  "permissions": ["core:default", "mediapipe:default", "mediapipe:allow-download"]
}
```

`mediapipe:default` covers everything that stays on disk: init, local model lookup, reading, importing bundled models with `importModel`, listing and removing cached models. `mediapipe:allow-download` is the **only** permission that lets the plugin touch the network — drop it and the app is fully offline. Inference and streams need no permission.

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
}, {
  onError: (e) => console.error("stream failed", e), // called when a frame throws; the stream stops afterwards
  maxFps: 30,                                        // optional rate cap (default: unlimited)
  // signal: abortSignal,                             // optional: aborting stops the stream
});

stopStream(task);                                  // false if nothing was running
```

Only the latest frame is processed on each animation tick — nothing is queued, so a slow consumer never accumulates latency. `FrameSource` is `HTMLVideoElement | HTMLCanvasElement | OffscreenCanvas | ImageBitmap | HTMLImageElement | ImageData | VideoFrame`. While a task is streaming, `processFrame(task, …)` and a second `startStream(task, …)` on the same task reject with `MP_STREAM_RUNNING`.

## Tasks

| `ModelName` | Output | Result type | Default model |
|---|---|---|---|
| `hand_landmarker` | 21 landmarks per hand, world landmarks, handedness | `HandResult` | `hand_landmarker.task` · 7.5 MiB |
| `gesture_recognizer` | Hand landmarks + canned gesture categories | `GestureResult` | `gesture_recognizer.task` · 8.0 MiB |
| `pose_landmarker` | 33 landmarks + world landmarks per pose | `PoseResult` | `pose_landmarker_lite.task` · 5.5 MiB |
| `face_detector` | Bounding boxes, categories and keypoints | `DetectionResult` | `blaze_face_short_range.tflite` · 224 KiB |
| `face_landmarker` | 478 landmarks, 52 blendshapes, 4×4 transformation matrix | `FaceResult` | `face_landmarker.task` · 3.6 MiB |

```ts
// Gesture recognizer
await ensureModel("gesture_recognizer");
const gesture = await createTask("gesture_recognizer", { numHands: 1 });
const gr = await processFrame(gesture, bitmap);
console.log(gr.gestures[0]?.categoryName, gr.gestures[0]?.score); // e.g. "Open_Palm" 0.65

// Pose landmarks
await ensureModel("pose_landmarker");
const pose = await createTask("pose_landmarker", { numPoses: 1 });
const pr = await processFrame(pose, bitmap);
console.log(pr.poses[0]?.landmarks.length, pr.poses[0]?.worldLandmarks.length); // 33, 33

// Face detector
await ensureModel("face_detector");
const detector = await createTask("face_detector", { minFaceDetectionConfidence: 0.5 });
const dr = await processFrame(detector, bitmap);
console.log(dr.detections[0]?.boundingBox, dr.detections[0]?.keypoints);

// Face landmarker (outputFaceBlendshapes / outputFacialTransformationMatrixes default to true)
await ensureModel("face_landmarker");
const face = await createTask("face_landmarker", { numFaces: 1 });
const fr = await processFrame(face, bitmap);
console.log(fr.faces[0]?.landmarks.length);        // 478
console.log(fr.faces[0]?.blendshapes);             // 52 blendshapes
console.log(fr.faces[0]?.transformationMatrix);    // 16 numbers (MediaPipe Matrix.data, not transposed)
```

### Options

`createTask(kind, options?)` — options apply per task kind; options valid for another kind are ignored, but values are still validated.

| Option | Tasks | Notes |
|---|---|---|
| `delegate` | all | `"GPU"` (default) or `"CPU"`; GPU falls back to CPU automatically. |
| `warmup` | all | Boolean, default `true`; run one dummy frame at creation (`task.warmupMs` is `0` when skipped). |
| `cacheModelBytes` | all | Boolean, default `true`; keep model bytes in memory (~8 MB/model) so later tasks skip the IPC read. |
| `modelBytes` | all | Non-empty `Uint8Array`; use these bytes directly, skipping the disk cache and `read_model` IPC; takes precedence over `cacheModelBytes` and is never cached. |
| `minTrackingConfidence` | hand, gesture, pose, face landmarker | Number 0–1. |
| `numHands` | hand, gesture | Integer 1–8; default 2 for hand, 1 for gesture. |
| `minHandDetectionConfidence`, `minHandPresenceConfidence` | hand, gesture | Number 0–1. |
| `numPoses` | pose | Integer 1–8, default 1. |
| `minPoseDetectionConfidence`, `minPosePresenceConfidence` | pose | Number 0–1. |
| `minFaceDetectionConfidence` | face detector, face landmarker | Number 0–1; for `face_detector` maps to MediaPipe `minDetectionConfidence`. |
| `minFaceSuppressionThreshold` | face detector | Number 0–1; maps to MediaPipe `minSuppressionThreshold`. |
| `numFaces` | face landmarker | Integer 1–8, default 1. |
| `minFacePresenceConfidence` | face landmarker | Number 0–1. |
| `outputFaceBlendshapes` | face landmarker | Boolean, default `true`. |
| `outputFacialTransformationMatrixes` | face landmarker | Boolean, default `true`. |

Counts outside 1–8, thresholds outside 0–1, non-boolean switches, an invalid `modelBytes`, a non-object options value or an unknown `delegate` reject with `MP_INVALID_ARGUMENT`. `task.numHands` is `0` for tasks that do not track hands (pose/face).

### Live updates and stream controls

```ts
import {
  updateTask, pauseStream, resumeStream, streamStats, setStreamSource, streamFrames,
} from "tauri-plugin-mediapipe";

// Hot-update thresholds / counts without reloading the model or switching IMAGE/VIDEO mode.
await updateTask(task, { numHands: 1, minHandDetectionConfidence: 0.7 });

pauseStream(task);                      // stops RAF; keeps VIDEO mode and task timestamps
resumeStream(task);                     // both return false if there is no stream in that state
console.log(streamStats(task));         // { frames, skippedFrames, fps, avgProcessingMs, lastProcessingMs, lastResultAt, paused, lastError }
setStreamSource(task, anotherVideo);    // hot-swap source; resets video dedupe, keeps timestamps monotonic

for await (const { result, frameIndex, timestampMs, processingMs } of streamFrames(task, video, {
  maxFps: 24,
  latestOnly: true,                     // default; false buffers in order up to 64 frames
  // signal: abortSignal,
})) {
  if (frameIndex > 100) break;          // break/return() stops the stream and cleans up
  drawSkeleton(result.hands[0]?.landmarks ?? []);
}
```

`updateTask` accepts `UpdateTaskOptions` (the hot-updatable subset of `CreateTaskOptions`: counts, thresholds and face-landmarker output switches). It calls MediaPipe `setOptions(partial)` only — no model reload, no running-mode switch; create-only fields (`delegate`, `warmup`, `cacheModelBytes`, `modelBytes`) or invalid values reject with `MP_INVALID_ARGUMENT`, closed tasks with `MP_TASK_CLOSED`.

`streamFrames` starts on the first `next()`; `break`/`return()`, `signal` abort, `stopStream(task)` and task close end iteration normally, while frame/task errors reject `next()` with the matching `MediaPipeError` and clean up. A pre-aborted signal yields an immediately-done iterator. `latestOnly: true` drops unread intermediate results (counted in `skippedFrames`); `latestOnly: false` buffers in order up to 64 frames, dropping the oldest. `streamFrames` shares the single-stream mutex with `startStream` (`MP_STREAM_RUNNING`).

## API reference

### Lifecycle and tasks

| Export | Purpose |
|---|---|
| `init(options?)` | Boot the engine and resolve the WASM runtime; retryable on failure; `dispose()` resets it so it can be called again |
| `initInfo()` | Payload of the last successful `init()` |
| `isInitialized()` | Whether `init()` has succeeded (`false` before init and after `dispose()`) |
| `createTask(kind, options?)` | Create a task for any `ModelName`; `options.modelBytes` skips the cache and `read_model` IPC |
| `processFrame(task, source)` | Single-frame inference in IMAGE mode; returns `ResultFor<K>` |
| `updateTask(task, options)` | Hot-update task options through MediaPipe `setOptions(partial)`; no reload/mode switch |
| `closeTask(task)` | Free the task's WASM graph; later calls reject with `MP_TASK_CLOSED` |
| `dispose()` | Close every task, release the engine and reset init state |

### Models

| Export | Purpose |
|---|---|
| `ensureModel(name, opts?)` | Ensure a model is cached, downloading if permitted; self-heals a corrupt cache |
| `downloadModel(name, opts?)` | Force a download; emits `mediapipe://model-progress` events |
| `listModels()` | Manifest + cache status for every known model (disk only) |
| `removeModel(name)` | Delete a cached model file (disk only) |
| `importModel(name, sourcePath)` | Verify size + SHA256 and copy a bundled manifest model file into the cache; disk only, no network |

### Streams

| Export | Purpose |
|---|---|
| `startStream(task, source, cb, opts?)` | Per-frame inference on the latest available frame; options `onError`, `maxFps`, `signal` |
| `stopStream(task)` | Stop streaming for that task (`false` if no stream) |
| `pauseStream(task)` | Pause a running stream (stops RAF, keeps VIDEO mode/timestamps); `false` if no stream or already paused |
| `resumeStream(task)` | Resume a paused stream without another `setOptions`; `false` if no stream or not paused |
| `streamStats(task)` | `StreamStats` snapshot for the running or last stopped/failed stream of that task, else `null` |
| `setStreamSource(task, source)` | Hot-swap the frame source of a running stream; `false` if no stream |
| `streamFrames(task, source, opts?)` | `AsyncIterableIterator<FrameResult<K>>` with `maxFps`, `signal`, `latestOnly` |

### Values and types

- Runtime values: `ErrorCodes`, `MediaPipeError`, `toMediaPipeError`.
- `ErrorCodes` maps the stable `MP_*` strings; every rejection is a `MediaPipeError` with `.code` and an optional `cause`; `toMediaPipeError(e)` normalizes anything else.
- `StartStreamOptions`: `{ onError?: (e: unknown) => void; maxFps?: number; signal?: AbortSignal }` (an already-aborted `signal` rejects `startStream` with `MP_INVALID_ARGUMENT`).
- `StreamFramesOptions`: `{ maxFps?: number; signal?: AbortSignal; latestOnly?: boolean }`.
- Types: `ModelName`, `ResultFor<K>`, `HandResult`, `GestureResult`, `PoseResult`, `DetectionResult`, `FaceResult`, `Landmark`, `Category`, `Blendshape`, `CreateTaskOptions`, `UpdateTaskOptions`, `Task<K>`, `StreamStats`, `FrameResult<K>`, `ModelEntry`, `ImportResult`, `InitInfo`, `MediaPipeError`, `ErrorCodes`, `ErrorCode`.

## Models & offline

Model files are not bundled (0.2–8 MB each). `ensureModel()` resolves them in order: **local copy** in the app data dir → **this repo's GitHub Releases** (only with `allow-download`) → **official MediaPipe bucket**. Downloaded bytes are SHA256-verified before being written; a mismatching source is skipped, and if every source fails the call rejects with `MP_MODEL_DOWNLOAD_FAILED`. A locally cached file that fails verification yields `MP_MODEL_CORRUPT` (`ensureModel` removes it and re-downloads when allowed). On the Rust side downloads honour `HTTPS_PROXY` / `HTTP_PROXY` and the system root certificate store (corporate proxies / self-signed CAs), and the overall download deadline is generous with a 180 s minimum per source (so an 8 MB model gets at least 180 s); `NO_PROXY` is not parsed by the underlying ureq 2 client. Full model table with SHA256 and URLs: [repository README](https://github.com/dsjerry/tauri-plugin-mediapipe#models--offline).

```ts
import { init, importModel, ensureModel, createTask, listModels, removeModel } from "tauri-plugin-mediapipe";

await init();

// Offline: import a model bundled with your app (disk only, SHA256-verified, no allow-download needed).
const imported = await importModel("hand_landmarker", "/app/resources/hand_landmarker.task");
console.log(imported.path, imported.size);       // ImportResult

// Custom / larger compatible model bytes skip the disk cache and read_model IPC.
const custom = await createTask("pose_landmarker", { modelBytes: customPoseTaskBytes });

const models = await listModels();               // [{ name, file, sha256, expectedSize, cached, actualSize, path, error }, …]
await removeModel("gesture_recognizer");         // disk only
```

`importModel` rejects with `MP_MODEL_CORRUPT` when the source size/SHA256 does not match, `MP_IO` when unreadable, `MP_UNKNOWN_MODEL` for unknown names and `MP_INVALID_ARGUMENT` for an empty/non-string `sourcePath`. Manually copying files into the `modelsDir` returned by `init()` still works (manifest file names: `hand_landmarker.task`, `gesture_recognizer.task`, `pose_landmarker_lite.task`, `blaze_face_short_range.tflite`, `face_landmarker.task`).

## Errors

| Code | Meaning |
|---|---|
| `MP_NOT_INITIALIZED` | `init()` was not called (or the engine was disposed) |
| `MP_INIT_FAILED` | `init()` could not reach the Rust half or resolve the WASM runtime; safe to retry |
| `MP_PERMISSION_DENIED` | A Tauri capability/permission rejected the command |
| `MP_MODEL_MISSING` | Model not cached and no download requested |
| `MP_DOWNLOAD_NOT_ALLOWED` | Model not cached and `allow-download` is missing |
| `MP_MODEL_DOWNLOAD_FAILED` | Every source failed, including downloaded bytes that failed SHA256 verification |
| `MP_MODEL_CORRUPT` | A locally cached file or an `importModel` source failed size/SHA256 verification |
| `MP_UNKNOWN_MODEL` | Not one of the five model names |
| `MP_TASK_NOT_FOUND` / `MP_TASK_CLOSED` | Unknown id / task already closed |
| `MP_STREAM_RUNNING` | `processFrame` while streaming, or a second stream for the same task |
| `MP_STREAM_NOT_RUNNING` | Internal VIDEO-mode mismatch (not a stream pause) |
| `MP_INVALID_ARGUMENT` | Invalid option/argument — see [Options](#options); includes bad `modelBytes`/`sourcePath`, invalid stream options, an aborted `signal` and invalid `updateTask` options |
| `MP_ENGINE_INIT_FAILED` | GPU **and** CPU delegates both failed |
| `MP_IO` / `MP_UNKNOWN` | Filesystem failure / anything not normalized above |

Full frozen list: [docs/api-stability.md §3](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/docs/api-stability.md#3-mp_-error-codes).

## Platform support

| Platform | WebView | Status |
|---|---|---|
| macOS | WKWebView | Verified — Apple Silicon, GPU delegate: ~11 ms median per 640×480 frame, ~55 fps stream |
| Windows | WebView2 | Verified in CI (`windows-latest`, CPU delegate, shared runner: ~74 ms per frame, ~14 fps) |
| Linux | WebKitGTK | Experimental / not yet verified; the Linux E2E probe is a non-blocking experimental CI job because headless CI WebKitGTK has no WebGL context (Windows remains the required E2E gate). Both SIMD and no-SIMD WASM builds ship, so older WebViews still start (GPU may fall back to CPU) |

## Notes

- **Inference only.** Camera capture is your app's job — `getUserMedia` is unreliable in WKWebView; capture in Rust (`nokhwa`) and feed frames into `processFrame` or a `<canvas>`.
- **Privacy.** No frame leaves the machine. The only network access is the optional model download; `importModel` and `createTask({ modelBytes })` work fully offline.
- **WASM runtime.** `init()` probes WebAssembly SIMD and picks `vision_wasm_internal.*` or `vision_wasm_nosimd_internal.*`; both ship in the package. Use `{ wasmBasePath }` to serve them yourself.
- **Pose masks.** Not exposed in this release (`outputSegmentationMasks` is fixed to `false`); all five models are the official default builds (float16; pose is the lite variant).

Full documentation, architecture (ADR-0001: WASM in WebView), camera recipes and benchmarks: **[github.com/dsjerry/tauri-plugin-mediapipe](https://github.com/dsjerry/tauri-plugin-mediapipe)** · [Chinese README](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/README.zh-CN.md) · [本包中文 README](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/guest-js/docs/README.zh-CN.md) · [Migration guide](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/docs/migration-0.1.0-alpha.3-to-1.0.md)

## License

MIT © 2026 dsjerry. Depends on [MediaPipe Tasks Vision](https://github.com/google-ai-edge/mediapipe) (Apache-2.0); the WASM runtime bundled in `dist/wasm/` is redistributed under Apache-2.0 — see [THIRD_PARTY_NOTICES.md](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/guest-js/THIRD_PARTY_NOTICES.md). `.task` model files are distributed by Google under their own terms and are not bundled here.
