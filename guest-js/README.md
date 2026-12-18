# tauri-plugin-mediapipe

**MediaPipe vision tasks for [Tauri v2](https://v2.tauri.app) — hand landmarks, gesture recognition, pose landmarks and face detection/landmarks, with WASM wiring, model distribution and task lifecycle already done.**

[English](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/guest-js/README.md) | [简体中文](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/guest-js/docs/README.zh-CN.md)

> **Status: release candidate (`1.0.0-rc.1`, published under the npm `next` dist-tag).** These docs describe `main` at **`1.0.0-rc.1`**. npm's `latest` dist-tag still points at **`0.1.0-alpha.3`**, which **lacks the model-management APIs** (`listModels`, `removeModel`, `downloadModel` and the self-healing `ensureModel`) — install `@next` for the API documented here. Verified end to end on macOS (Apple Silicon, WKWebView, GPU delegate): 21 landmarks per hand; sample measurements (conditions in [docs/e2e-probe.md](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/docs/e2e-probe.md)) — ~11 ms median per 640×480 static frame, ~55 fps stream. **Windows is verified** by the CI acceptance probe on `windows-latest` (WebView2, CPU delegate, ~74 ms per frame / ~14 fps on a shared runner). **Linux is not verified yet** — WebKitGTK has no WebGL context in a headless CI runner, so inference cannot start.

This npm package is the **JavaScript half** of the plugin. Tauri v2 plugins always ship as a pair, so you also need the Rust crate of the same name:

```bash
cargo add tauri-plugin-mediapipe
npm  install tauri-plugin-mediapipe@next   # 1.0.0-rc.1 RC — the API documented here

# `@alpha` currently resolves to 0.1.0-alpha.3, which lacks listModels/removeModel/downloadModel:
# cargo add tauri-plugin-mediapipe --version 0.1.0-alpha.3
# npm  install tauri-plugin-mediapipe@alpha
```

The Rust crate and the npm package must come from the same version. There is no working `npm install git+…` path for tracking `main`: the repository root has no `package.json` and `guest-js/dist` is gitignored — build the tarball locally (`cd guest-js && npm ci && npm run build && npm pack`) instead.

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

`mediapipe:default` covers everything that stays on disk (init, local cached-model lookup, reading, importing bundled models with `importModel`, **list/remove** of cached models). `mediapipe:allow-download` is the **only** permission that lets the plugin touch the network — drop it and the app is fully offline. Inference and streams need no permission.

### 4. Models

Model files are not bundled (they range from 229,746 B for `blaze_face_short_range.tflite` to 8,373,440 B for `gesture_recognizer.task`). `ensureModel()` resolves them in order:

1. **Local copy** in the app data dir → used as-is, works offline.
2. **This repo's GitHub Releases** — only with `allow-download`.
3. **Official MediaPipe bucket** — fallback.

Downloaded bytes are SHA256-verified before being written: a source whose bytes do not match is skipped and the next source is tried; if every source fails the call rejects with `MP_MODEL_DOWNLOAD_FAILED`. A **locally cached** file that fails size/SHA256 verification yields `MP_MODEL_CORRUPT` (`ensureModel` removes it and re-downloads when downloads are allowed). Full model table: [repository README](https://github.com/dsjerry/tauri-plugin-mediapipe#models--where-they-come-from).

To ship offline, bundle the model files with your app and import them once at startup with `importModel(name, resourcePath)` (disk only; verifies size + SHA256 atomically, no network or `allow-download` needed). Manually copying the model files into the `modelsDir` returned by `init()` (`<app_data_dir>/mediapipe/models`, manifest file names: `hand_landmarker.task`, `gesture_recognizer.task`, `pose_landmarker_lite.task`, `blaze_face_short_range.tflite`, `face_landmarker.task`) still works. The full manifest table (file, size, SHA256 and official URL — all official bucket URLs are pinned to `/float16/1/`) lives in the [repository README](https://github.com/dsjerry/tauri-plugin-mediapipe#models--where-they-come-from). Compatible custom `.task` bytes can be passed directly to `createTask(kind, { modelBytes })`.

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
});

stopStream(task);                                  // false if nothing was running
```

Only the latest frame is processed on each animation tick — nothing is queued, so a slow consumer never accumulates latency. `FrameSource` is `HTMLVideoElement | HTMLCanvasElement | OffscreenCanvas | ImageBitmap | HTMLImageElement | ImageData | VideoFrame`. While a task is streaming, `processFrame(task, …)` and a second `startStream(task, …)` on the same task reject with `MP_STREAM_RUNNING`.

### Live task updates, stream controls and async iteration

```ts
import {
  updateTask, pauseStream, resumeStream, streamStats, setStreamSource, streamFrames,
} from "tauri-plugin-mediapipe";

// Hot-update thresholds / counts without reloading the model or switching IMAGE/VIDEO mode.
await updateTask(task, { numHands: 1, minHandDetectionConfidence: 0.7 });

// Pause / resume a running stream; VIDEO mode and monotonic timestamps are kept.
pauseStream(task);                      // false when there is no stream or it is already paused
resumeStream(task);                     // false when there is no stream or it is not paused
console.log(streamStats(task));         // { frames, skippedFrames, fps, avgProcessingMs, lastProcessingMs, lastResultAt, paused, lastError }
setStreamSource(task, anotherVideo);    // hot-swap source; resets video dedupe, keeps timestamps monotonic

// Async iterator over processed frames; shares the single-stream mutex with startStream.
for await (const { result, frameIndex, timestampMs, processingMs } of streamFrames(task, video, {
  maxFps: 24,
  latestOnly: true,                     // default: keep only the latest unread result
  // signal: abortSignal,
})) {
  if (frameIndex > 100) break;          // break/return() stops the stream and cleans up
  drawSkeleton(result.hands[0]?.landmarks ?? []);
}
```

`updateTask` accepts `UpdateTaskOptions` — the hot-updatable subset of `CreateTaskOptions` (counts, thresholds and the face landmarker output switches). It never reloads the model (`baseOptions`/`modelAssetBuffer` are not sent) and never changes running mode; non-object/null options, create-only fields (`delegate`, `warmup`, `cacheModelBytes`, `modelBytes`) or out-of-range values reject with `MP_INVALID_ARGUMENT`, and closed tasks reject with `MP_TASK_CLOSED`.

`streamStats` returns live counters or the final snapshot of the last stopped/failed stream for that task id (bounded per-id cache, cleared when a new stream starts or on `dispose()`); it returns `null` if the task never streamed. `streamFrames` starts on the first `next()`; `break`/`return()`, `signal` abort, `stopStream(task)` and task close end iteration normally, while frame/task errors reject `next()` with the matching `MediaPipeError` and clean up. A pre-aborted signal yields an immediately-done iterator. With `latestOnly: true` (default) unread intermediate results are dropped and counted in `skippedFrames`; with `latestOnly: false` results are buffered in order up to 64 frames, dropping the oldest beyond that (also counted). Calling `streamFrames` for a task that is already streaming (or vice versa) rejects with `MP_STREAM_RUNNING`.

### Gestures → "Open_Palm", "Victory", "Thumb_Up", …

```ts
const gesture = await createTask("gesture_recognizer", { numHands: 1 });
const result = await processFrame(gesture, bitmap);

console.log(result.gestures[0]?.categoryName, result.gestures[0]?.score); // "Open_Palm" 0.65
```

Several tasks may live at once (hand + gesture, or two of a kind). `dispose()` closes all of them at shutdown.

### Pose landmarks → 33 points per pose

```ts
await ensureModel("pose_landmarker");
const pose = await createTask("pose_landmarker", {
  numPoses: 1,                       // 1–8, default 1
  minPoseDetectionConfidence: 0.5,   // optional 0–1 thresholds
  minPosePresenceConfidence: 0.5,
  minTrackingConfidence: 0.5,
});
const poseResult = await processFrame(pose, bitmap);
for (const p of poseResult.poses) {
  console.log(p.landmarks.length, p.landmarks[0]?.visibility); // 33 points; visibility/presence kept when present
  console.log(p.worldLandmarks.length);                        // 33 world landmarks
}
```

The official `pose_landmarker_lite` model is used; pose segmentation masks are not exposed (`outputSegmentationMasks` is fixed to `false`).

### Face detection → boxes + categories + keypoints

```ts
await ensureModel("face_detector");
const detector = await createTask("face_detector", {
  minFaceDetectionConfidence: 0.5,   // mapped to MediaPipe minDetectionConfidence
  minFaceSuppressionThreshold: 0.3,  // mapped to MediaPipe minSuppressionThreshold
});
const detectionResult = await processFrame(detector, bitmap);
for (const d of detectionResult.detections) {
  console.log(d.boundingBox);       // { originX, originY, width, height, angle? }
  console.log(d.categories[0]);     // { index, categoryName, displayName?, score }
  console.log(d.keypoints);         // normalized 2D keypoints ({ x, y, z: 0 })
}
```

### Face landmarks → 478 points, blendshapes, transformation matrix

```ts
await ensureModel("face_landmarker");
const face = await createTask("face_landmarker", {
  numFaces: 1,                                // 1–8, default 1
  minFaceDetectionConfidence: 0.5,
  minFacePresenceConfidence: 0.5,
  minTrackingConfidence: 0.5,
  outputFaceBlendshapes: true,                // default true; false omits Face.blendshapes
  outputFacialTransformationMatrixes: true,   // default true; false omits Face.transformationMatrix
});
const faceResult = await processFrame(face, bitmap);
const firstFace = faceResult.faces[0];
console.log(firstFace?.landmarks.length);     // 478 normalized landmarks
console.log(firstFace?.blendshapes);          // 52 blendshapes, or undefined when disabled
console.log(firstFace?.transformationMatrix); // 16 numbers from MediaPipe Matrix.data (not transposed), or undefined
```

All five model kinds share the same `processFrame` / `startStream` lifecycle, GPU→CPU fallback, warm-up, model-byte cache and option validation. Options apply per task kind; valid options a kind does not use are ignored.

### Model cache → inspect, force-download, remove

```ts
import { init, listModels, downloadModel, removeModel, ensureModel, importModel, createTask } from "tauri-plugin-mediapipe";

const info = await init();
console.log(info.modelsDir, info.cached);        // cache dir + verified model names

const models = await listModels();               // manifest + cache state
// [{ name, file, sha256, expectedSize, cached, actualSize, path, error }, …]

await removeModel("gesture_recognizer");         // disk only
await ensureModel("gesture_recognizer");         // downloads again if permitted

await downloadModel("hand_landmarker", {
  onProgress: ({ received, total }) => console.log(received, total),
});                                              // force re-download

// Offline: import a model bundled with your app (disk only, SHA256-verified).
const imported = await importModel("hand_landmarker", "/app/resources/hand_landmarker.task");
console.log(imported.path, imported.size);

// Custom / larger compatible model bytes bypass the cache and read_model IPC.
const custom = await createTask("pose_landmarker", { modelBytes: customPoseTaskBytes });
```

`ensureModel` self-heals a corrupt cache when downloads are allowed. `listModels().error` tells `MP_MODEL_MISSING` from `MP_MODEL_CORRUPT`.

`importModel(name, sourcePath)` copies a locally bundled manifest model file into the cache after verifying its size and SHA256 and writing it atomically; it never touches the network (no `allow-download` needed). It rejects with `MP_MODEL_CORRUPT` when the source size/SHA256 does not match, `MP_IO` when the source cannot be read, and `MP_UNKNOWN_MODEL` for unknown model names. `createTask(kind, { modelBytes })` accepts a non-empty `Uint8Array` directly, skipping the disk cache and `read_model` IPC (useful for offline/self-trained `.task` files or larger official variants); it is not written to disk or the in-memory model cache and still needs the matching `kind`.

## API

| Export | Purpose |
|---|---|
| `init(options?)` | Boot the engine and resolve the WASM runtime; retryable on failure; `dispose()` resets it so it can be called again |
| `initInfo()` | Payload of the last successful `init()` |
| `isInitialized()` | Whether `init()` has succeeded (`false` before init and after `dispose()`) |
| `ensureModel(name, opts?)` | Ensure a model is cached, downloading if permitted; self-heals a corrupt cache |
| `downloadModel(name, opts?)` | Force a download; emits `mediapipe://model-progress` events |
| `listModels()` | Manifest + cache status for every known model (disk only) |
| `removeModel(name)` | Delete a cached model file (disk only) |
| `importModel(name, sourcePath)` | Import a locally bundled manifest model file into the cache after verifying size + SHA256; disk only, no network (`MP_MODEL_CORRUPT` on mismatch, `MP_IO` if unreadable, `MP_UNKNOWN_MODEL` for unknown names) |
| `createTask(kind, options?)` | Create a task for `hand_landmarker`, `gesture_recognizer`, `pose_landmarker`, `face_detector` or `face_landmarker`; pass `options.modelBytes` to skip the cache and `read_model` IPC |
| `processFrame(task, source)` | Single-frame inference on any `FrameSource` (`HTMLVideoElement`, `HTMLCanvasElement`, `OffscreenCanvas`, `ImageBitmap`, `HTMLImageElement`, `ImageData`, `VideoFrame`) |
| `updateTask(task, options)` | Hot-update task options (`UpdateTaskOptions`) through MediaPipe `setOptions(partial)`; no model reload, no running-mode switch; validates first (`MP_INVALID_ARGUMENT`), closed task (`MP_TASK_CLOSED`) |
| `startStream(task, source, cb, opts?)` | Per-frame inference on the latest available frame; `opts.onError(e)` fires when a frame throws and stops the stream; `opts.maxFps` caps the frame rate; `opts.signal` stops on abort |
| `stopStream(task)` | Stop streaming for that task |
| `pauseStream(task)` | Pause a running stream (stops RAF, keeps VIDEO mode and task timestamps); `false` when no stream or already paused |
| `resumeStream(task)` | Resume a paused stream without another `setOptions`; `false` when no stream or not paused |
| `streamStats(task)` | `StreamStats` snapshot for the running stream or the last stopped/failed stream of that task id, else `null` |
| `setStreamSource(task, source)` | Hot-swap the frame source of a running stream (resets video-time dedupe, keeps timestamps monotonic); `false` when no stream |
| `streamFrames(task, source, opts?)` | `AsyncIterableIterator<FrameResult<K>>` sharing the stream mutex with `startStream`; options `maxFps`, `signal`, `latestOnly` (default `true`; `false` buffers up to 64 frames) |
| `closeTask(task)` | Free the WASM graph |
| `dispose()` | Close every task, release the engine and reset init state |

`createTask` options: common `delegate`, `warmup` (boolean, default `true` — run one dummy frame at creation so the first real frame is fast; `task.warmupMs` is `0` when skipped), `cacheModelBytes` (boolean, default `true` — keep the model bytes in memory so later tasks of the same model skip the IPC read; set `false` to save memory), `modelBytes` (non-empty `Uint8Array` — use these bytes directly, bypassing the disk cache and `read_model` IPC; takes precedence over `cacheModelBytes` and is never stored in the model-byte cache), `minTrackingConfidence` (hand/gesture/pose/face-landmarker). Hand/gesture: `numHands` (integer 1–8; default 2 for hand, 1 for gesture), `minHandDetectionConfidence`, `minHandPresenceConfidence`. Pose: `numPoses` (1–8, default 1), `minPoseDetectionConfidence`, `minPosePresenceConfidence`. Face detector: `minFaceDetectionConfidence` (→ MediaPipe `minDetectionConfidence`), `minFaceSuppressionThreshold` (→ `minSuppressionThreshold`). Face landmarker: `numFaces` (1–8, default 1), `minFaceDetectionConfidence`, `minFacePresenceConfidence`, `outputFaceBlendshapes` (boolean, default `true`), `outputFacialTransformationMatrixes` (boolean, default `true`). Counts outside 1–8, thresholds outside 0–1, non-boolean switches, an invalid `modelBytes` or an unknown `delegate` reject with `MP_INVALID_ARGUMENT`. `task.numHands` is `0` for tasks that do not track hands (pose/face).

`startStream(task, source, onResult, opts?)` accepts `StartStreamOptions`: `onError?: (e: unknown) => void` (called when a frame throws; the stream stops afterwards), `maxFps?: number` (optional rate cap, default unlimited), `signal?: AbortSignal` (stops the stream on abort; an already-aborted signal rejects with `MP_INVALID_ARGUMENT`).

Types: `HandResult`, `GestureResult`, `PoseResult`, `DetectionResult`, `FaceResult`, `Landmark`, `Category`, `Blendshape`, `CreateTaskOptions`, `UpdateTaskOptions`, `StreamStats`, `StreamFramesOptions`, `FrameResult<K>`, `Task<K>`, `ModelEntry`, `ImportResult`, `InitInfo`, `MediaPipeError`, `ErrorCodes`. `ResultFor<K>` maps each `ModelName` to its result type.

## Errors

Every rejection is a `MediaPipeError` with a stable `MP_`-prefixed `code`, so branch on the code instead of parsing messages. `toMediaPipeError(e)` normalizes anything else.

| Code | Meaning |
|---|---|
| `MP_NOT_INITIALIZED` | `init()` was not called |
| `MP_INIT_FAILED` | `init()` could not reach the Rust half or resolve the WASM runtime; retry is safe |
| `MP_PERMISSION_DENIED` | A Tauri capability/permission rejected the command |
| `MP_MODEL_MISSING` | Model not cached and no download requested |
| `MP_DOWNLOAD_NOT_ALLOWED` | Model not cached and `allow-download` is missing |
| `MP_MODEL_DOWNLOAD_FAILED` | Every source failed (repo release, then official bucket), including downloaded bytes that failed SHA256 verification |
| `MP_MODEL_CORRUPT` | A locally cached file failed size/SHA256 verification, or an `importModel` source file's size/SHA256 does not match the manifest — `ensureModel` self-heals by re-downloading when allowed |
| `MP_UNKNOWN_MODEL` | Not one of `hand_landmarker` / `gesture_recognizer` / `pose_landmarker` / `face_detector` / `face_landmarker` |
| `MP_TASK_NOT_FOUND` / `MP_TASK_CLOSED` | Unknown id / task already closed |
| `MP_STREAM_RUNNING` | `processFrame` while streaming, or a second stream for the same task |
| `MP_STREAM_NOT_RUNNING` | Internal VIDEO-mode mismatch (not a stream pause) |
| `MP_INVALID_ARGUMENT` | An option is invalid: `numHands` / `numPoses` / `numFaces` (integers 1–8), `delegate`, any confidence threshold (0–1), a non-boolean switch (`warmup`, `cacheModelBytes`, `outputFaceBlendshapes`, `outputFacialTransformationMatrixes`), a `modelBytes` value that is not a non-empty `Uint8Array`, an empty/non-string `importModel` `sourcePath`, invalid `startStream`/`streamFrames` options (`maxFps`, `latestOnly`, `signal`), an already-aborted `signal` passed to `startStream`, or `updateTask` options that are null/non-object, contain create-only fields (`delegate`, `warmup`, `cacheModelBytes`, `modelBytes`) or have invalid values |
| `MP_ENGINE_INIT_FAILED` | GPU **and** CPU delegates both failed |
| `MP_IO` / `MP_UNKNOWN` | Filesystem failure / anything not normalized above |

The full frozen list is in [docs/api-stability.md §3](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/docs/api-stability.md#3-mp_-error-codes).

## Platform support

| Platform | WebView | Status |
|---|---|---|
| macOS | WKWebView | Verified — Apple Silicon, GPU delegate: ~11 ms median per 640×480 frame, ~55 fps stream (sample measurements, conditions in [docs/e2e-probe.md](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/docs/e2e-probe.md)) |
| Windows | WebView2 | Verified in CI (`windows-latest`, CPU delegate, shared runner: ~74 ms per frame, ~14 fps) |
| Linux | WebKitGTK | Not yet verified; headless CI WebKitGTK has no WebGL context. SIMD and no-SIMD WASM builds are both shipped, so older WebViews still start (GPU may fall back to CPU) |

## Notes

- **Inference only.** Camera capture is your app's job — `getUserMedia` is unreliable in WKWebView; capture in Rust (`nokhwa`) and feed frames into `processFrame` or a `<canvas>`.
- **Privacy.** No frame ever leaves the machine. The only network access is the optional model download; `importModel` and `createTask({ modelBytes })` work fully offline.
- **WASM runtime.** `init()` probes WebAssembly SIMD and picks `vision_wasm_internal.*` or `vision_wasm_nosimd_internal.*`; both ship in the package. Use `{ wasmBasePath }` to serve them yourself.
- **Models.** All five manifest models use the official default builds (float16; pose is the lite variant); pose segmentation masks are not exposed in this release. `importModel(name, sourcePath)` imports a bundled manifest file offline; compatible custom `.task` bytes can be passed to `createTask(kind, { modelBytes })`.

Full documentation, architecture (ADR-0001: WASM in WebView), camera recipes and benchmarks: **[github.com/dsjerry/tauri-plugin-mediapipe](https://github.com/dsjerry/tauri-plugin-mediapipe)** · [中文文档](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/README.zh-CN.md) · [Chinese README for this package](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/guest-js/docs/README.zh-CN.md)

## License

MIT © 2026 dsjerry. Depends on [MediaPipe Tasks Vision](https://github.com/google-ai-edge/mediapipe) (Apache-2.0); the WASM runtime bundled in `dist/wasm/` is redistributed under Apache-2.0 — see [THIRD_PARTY_NOTICES.md](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/guest-js/THIRD_PARTY_NOTICES.md). `.task` model files are distributed by Google under their own terms and are not bundled here.
