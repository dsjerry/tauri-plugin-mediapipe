# tauri-plugin-mediapipe

[![Status: release candidate](https://img.shields.io/badge/status-release--candidate-orange)](./docs/releasing.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

**MediaPipe vision tasks for [Tauri v2](https://v2.tauri.app) — hand landmarks, gesture recognition, pose landmarks and face detection/landmarks, with the WASM wiring, model distribution and task lifecycle done for you.**

[English](./README.md) | [简体中文](./README.zh-CN.md)

> **Status: release candidate `1.0.0-rc.2`.** Published on [crates.io](https://crates.io/crates/tauri-plugin-mediapipe) and npm (`latest` and `next` both point at `1.0.0-rc.2`; the old `0.1.0-alpha.3` is deprecated). Verified on macOS and Windows CI; Linux is not verified yet — the Linux E2E probe is an experimental, non-blocking CI job because headless WebKitGTK has no WebGL context — see [Platform support](#platform-support).
>
> Docs: [CHANGELOG](./CHANGELOG.md) · [API stability](./docs/api-stability.md) · [Releasing](./docs/releasing.md) · [Migration 0.1.0-alpha.3 → 1.0](./docs/migration-0.1.0-alpha.3-to-1.0.md) · [e2e probe](./docs/e2e-probe.md) · [ADR-0001](./docs/adr-0001-engine-path.md)

**Contents:** [Why](#why) · [Scope](#scope) · [Quick start](#quick-start) · [Tasks & options](#tasks--options) · [Models & offline](#models--offline) · [Streams & live updates](#streams--live-updates) · [Errors](#errors) · [Platform support](#platform-support) · [Permissions, privacy & CSP](#permissions-privacy--csp) · [Camera](#camera) · [Development](#development) · [License](#license)

## Why

Running [MediaPipe](https://ai.google.dev/edge/mediapipe) inside a Tauri app means solving the same problems every time:

1. Wiring the WASM runtime, `.task` models, asset paths and bundling rules inside the WebView.
2. Model files are 0.2–8 MB each; committing them bloats the repo, and pulling them from a CDN breaks offline use.
3. `getUserMedia` is unreliable in WKWebView on macOS, so "just open the camera in JS" is not a plan.
4. Re-implementing init, task lifecycle and result parsing glue in every app.

This plugin packages that glue so the app side stays a few lines of TypeScript.

## Scope

| In v1 | Not in v1 |
|---|---|
| `hand_landmarker`, `gesture_recognizer`, `pose_landmarker`, `face_detector`, `face_landmarker` | Training or custom model conversion (compatible bytes can still be loaded with `createTask({ modelBytes })`) |
| Static image and video-stream modes | Pose segmentation masks (not exposed) |
| Model download + SHA256 verification + local-first cache; inspect/remove/import cached models | AI Edge LLM inference; a non-Tauri web build (use official `@mediapipe/tasks-vision`) |
| macOS / Windows (Linux experimental, not yet verified) | Camera capture — see [Camera](#camera) |

## Quick start

### Install

Install both halves at the same version — the Rust crate and the npm package:

```bash
cargo add tauri-plugin-mediapipe --version 1.0.0-rc.2
npm install tauri-plugin-mediapipe@next
```

`npm install tauri-plugin-mediapipe@alpha` resolves to `0.1.0-alpha.3`, which lacks `listModels`, `removeModel`, `downloadModel` and the self-healing `ensureModel`. Use `@next` for the API documented here. Upgrading from `0.1.0-alpha.3`? See the [migration guide](./docs/migration-0.1.0-alpha.3-to-1.0.md).

- **Rust crate** owns the plugin entry, capability permissions, and downloading / SHA256-verifying / caching models in the app data dir.
- **npm package** owns the TypeScript API, task lifecycle and the `@mediapipe/tasks-vision` engine that runs inside the WebView.

The Rust half never touches frames; all inference happens in the WebView.

<details>
<summary>Tracking <code>main</code> instead of a published version</summary>

The Rust half works with `cargo add --git https://github.com/dsjerry/tauri-plugin-mediapipe tauri-plugin-mediapipe`. The JS half cannot be installed with `npm install git+…` (no root `package.json`, and `guest-js/dist` is gitignored); build a tarball locally instead:

```bash
cd guest-js && npm ci && npm run build && npm pack   # → tauri-plugin-mediapipe-<version>.tgz
# in your app: npm install /path/to/tauri-plugin-mediapipe-<version>.tgz
```

</details>

**Vite dev-server note:** the package resolves its WASM runtime relative to its own module, which dependency pre-bundling breaks. Add this for `tauri dev`; production builds need nothing.

```ts
// vite.config.ts
export default defineConfig({ optimizeDeps: { exclude: ["tauri-plugin-mediapipe"] } });
```

### Register the plugin (Rust)

```rust
fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_mediapipe::init())
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
```

Grant the permissions in `src-tauri/capabilities/default.json`:

```json
{
  "identifier": "default",
  "windows": ["main"],
  "permissions": ["core:default", "mediapipe:default", "mediapipe:allow-download"]
}
```

`mediapipe:default` covers everything that stays on disk (init, local lookup, reading, importing bundled models with `importModel`, listing and removing cached models). `mediapipe:allow-download` is the only permission that lets the plugin touch the network; remove it and the app is fully offline. Task creation, inference and streams run inside the WebView and need no permission. See [Permissions, privacy & CSP](#permissions-privacy--csp).

### Hand landmarks from an image

```ts
import { init, ensureModel, createTask, processFrame, closeTask } from "tauri-plugin-mediapipe";

await init();                            // once, before anything else
await ensureModel("hand_landmarker");    // local copy first; downloads only if allowed

const task = await createTask("hand_landmarker", {
  numHands: 2,
  delegate: "GPU",                       // GPU → CPU fallback is automatic; task.delegate reports the result
});

const bitmap = await createImageBitmap(await fetch("/hand.jpg").then((r) => r.blob()));
const result = await processFrame(task, bitmap);   // pass the Task, not task.id, for typed results

for (const hand of result.hands) {
  console.log(hand.handedness, hand.landmarks);    // "Left" | "Right" + 21 normalized {x, y, z}
}

await closeTask(task);                   // frees the WASM graph; later calls reject with MP_TASK_CLOSED
```

The first task creation compiles shaders (seconds when cold, ~150 ms afterwards). `warmup: false` skips the warm-up frame (`task.warmupMs` becomes `0`).

### Video stream

```ts
import { startStream, stopStream } from "tauri-plugin-mediapipe";

const video = document.querySelector("video") as HTMLVideoElement; // fed by your capture pipeline

await startStream(task, video, (result) => {
  drawSkeleton(result.hands[0]?.landmarks ?? []);   // once per processed frame
}, {
  onError: (e) => console.error("stream failed", e), // called when a frame throws; the stream stops afterwards
  maxFps: 30,                                       // optional rate cap (default: unlimited)
  // signal: abortSignal,                             // optional: aborting stops the stream
});

stopStream(task);                                   // returns false if nothing was running
```

Only the latest frame is processed on each animation tick — nothing is queued, so a slow consumer never builds latency. `FrameSource` is `HTMLVideoElement | HTMLCanvasElement | OffscreenCanvas | ImageBitmap | HTMLImageElement | ImageData | VideoFrame`. An already-aborted `signal` rejects `startStream` with `MP_INVALID_ARGUMENT`. While a task is streaming, `processFrame(task, …)` and a second `startStream(task, …)` on the same task reject with `MP_STREAM_RUNNING` — call `stopStream` first. See [Streams & live updates](#streams--live-updates) for pause/resume, stats and async iteration.

## Tasks & options

All five models share the same `processFrame` / `startStream` lifecycle, GPU→CPU fallback, warm-up, model-byte cache and option validation. `processFrame` returns a typed result based on the task's `ModelName` (`ResultFor<K>`).

| `ModelName` | Output | Result type | Default model |
|---|---|---|---|
| `hand_landmarker` | 21 landmarks per hand, world landmarks, handedness | `HandResult` | `hand_landmarker.task` · 7.5 MiB |
| `gesture_recognizer` | Hand landmarks + canned gesture categories | `GestureResult` | `gesture_recognizer.task` · 8.0 MiB |
| `pose_landmarker` | 33 landmarks + world landmarks per pose | `PoseResult` | `pose_landmarker_lite.task` · 5.5 MiB |
| `face_detector` | Bounding boxes, categories and keypoints | `DetectionResult` | `blaze_face_short_range.tflite` · 224 KiB |
| `face_landmarker` | 478 landmarks, 52 blendshapes, 4×4 transformation matrix | `FaceResult` | `face_landmarker.task` · 3.6 MiB |

### Gesture recognizer

```ts
await ensureModel("gesture_recognizer");
const gesture = await createTask("gesture_recognizer", { numHands: 1 });

const result = await processFrame(gesture, bitmap);
console.log(result.gestures[0]?.categoryName, result.gestures[0]?.score); // e.g. "Open_Palm" 0.65
```

### Pose landmarks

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
  console.log(p.landmarks.length);          // 33 normalized {x, y, z, visibility?, presence?}
  console.log(p.landmarks[0]?.visibility);  // kept when MediaPipe provides it
  console.log(p.worldLandmarks.length);     // 33 world landmarks
}
```

The official `pose_landmarker_lite` model is used; pose segmentation masks are not exposed in this release (`outputSegmentationMasks` is fixed to `false`).

### Face detector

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
  console.log(d.keypoints);         // normalized keypoints ({ x, y, z: 0 })
}
```

### Face landmarker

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
const first = faceResult.faces[0];
console.log(first?.landmarks.length);         // 478 normalized landmarks
console.log(first?.blendshapes);              // 52 blendshapes, or undefined when disabled
console.log(first?.transformationMatrix);     // 16 numbers from MediaPipe Matrix.data (not transposed)
```

### Options

`createTask(kind, options?)` accepts the options below. Options that are valid for a different task kind are ignored; values are still validated.

| Option | Applies to | Notes |
|---|---|---|
| `delegate` | all | `"GPU"` (default) or `"CPU"`. GPU falls back to CPU automatically. |
| `warmup` | all | Boolean, default `true`. Runs one dummy frame at creation; `task.warmupMs` is `0` when skipped. |
| `cacheModelBytes` | all | Boolean, default `true`. Keeps model bytes in memory (~8 MB/model) so later tasks skip the IPC read. |
| `modelBytes` | all | Non-empty `Uint8Array`. Use these bytes directly, skipping the disk cache and `read_model` IPC; takes precedence over `cacheModelBytes` and is never stored in the model-byte cache. |
| `minTrackingConfidence` | hand, gesture, pose, face landmarker | Number 0–1. |
| `numHands` | hand, gesture | Integer 1–8. Default 2 for hand, 1 for gesture. |
| `minHandDetectionConfidence`, `minHandPresenceConfidence` | hand, gesture | Number 0–1. |
| `numPoses` | pose | Integer 1–8, default 1. |
| `minPoseDetectionConfidence`, `minPosePresenceConfidence` | pose | Number 0–1. |
| `minFaceDetectionConfidence` | face detector, face landmarker | Number 0–1. For `face_detector` this maps to MediaPipe `minDetectionConfidence`. |
| `minFaceSuppressionThreshold` | face detector | Number 0–1; maps to MediaPipe `minSuppressionThreshold`. |
| `numFaces` | face landmarker | Integer 1–8, default 1. |
| `minFacePresenceConfidence` | face landmarker | Number 0–1. |
| `outputFaceBlendshapes` | face landmarker | Boolean, default `true`. |
| `outputFacialTransformationMatrixes` | face landmarker | Boolean, default `true`. |

Counts must be integers 1–8, thresholds numbers 0–1, and boolean switches actual booleans — invalid values, an unknown `delegate`, a non-object options value or a non-`Uint8Array` `modelBytes` reject with `MP_INVALID_ARGUMENT`. `task.numHands` is `0` for tasks that do not track hands (pose/face).

Several tasks (hand + gesture, or two of a kind) can live at once. `closeTask(task)` frees that task's WASM graph; later calls reject with `MP_TASK_CLOSED`. `dispose()` closes all tasks and resets the engine state (a later `init()` starts fresh). `initInfo()` returns the last successful `init()` payload and `isInitialized()` reports whether `init()` has succeeded.

## Models & offline

Model files are not bundled with either package and are not mirrored on GitHub Releases. `ensureModel()` resolves them in this order:

1. **Local copy** in the app data dir → used as-is (works fully offline).
2. **Official MediaPipe model bucket** — only with the `allow-download` permission.

Downloaded bytes are verified against the pinned SHA256 before anything is written; a mismatch or a failed download rejects with `MP_MODEL_DOWNLOAD_FAILED`. A **locally cached** file that fails size or SHA256 verification instead yields `MP_MODEL_CORRUPT` (`ensureModel` removes it and re-downloads when downloads are allowed).

Verification results are cached **per process**: an unchanged file (size, modification time, inode/change time) is hashed at most once per run, so repeated `ensureModel` / `createTask` calls do not re-hash 8 MB. The cache is not persisted, so a cold start re-verifies each cached model once (~4 ms per 8 MB model).

On the Rust side, model downloads honour the standard `HTTPS_PROXY` / `HTTP_PROXY` environment variables and trust the system root certificate store (useful behind a corporate proxy or a self-signed CA). The overall download deadline is generous and scales with the file size, with a 180 s minimum per source (so an 8 MB model gets at least 180 s). `NO_PROXY` is not parsed by the underlying ureq 2 client and is not supported. If the official bucket is slow or unreachable, configure a proxy or ship the models with your app via `importModel` / `createTask({ modelBytes })` (fully offline).

| Model | File | Size |
|---|---|---|
| `hand_landmarker` | `hand_landmarker.task` | 7,819,105 B (≈ 7.5 MiB) |
| `gesture_recognizer` | `gesture_recognizer.task` | 8,373,440 B (≈ 8.0 MiB) |
| `pose_landmarker` | `pose_landmarker_lite.task` | 5,777,746 B (≈ 5.5 MiB) |
| `face_detector` | `blaze_face_short_range.tflite` | 229,746 B (≈ 224 KiB) |
| `face_landmarker` | `face_landmarker.task` | 3,758,596 B (≈ 3.6 MiB) |

Official bucket URLs are version-pinned (`/float16/1/`; `gesture_recognizer` used `/latest/` in older manifests). All models are the official default builds (float16; pose is the lite variant).

<details>
<summary>Pinned SHA256 and official URLs</summary>

| Model | SHA256 | Official URL |
|---|---|---|
| `hand_landmarker` | `fbc2a30080c3c557093b5ddfc334698132eb341044ccee322ccf8bcf3607cde1` | `https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task` |
| `gesture_recognizer` | `97952348cf6a6a4915c2ea1496b4b37ebabc50cbbf80571435643c455f2b0482` | `https://storage.googleapis.com/mediapipe-models/gesture_recognizer/gesture_recognizer/float16/1/gesture_recognizer.task` |
| `pose_landmarker` | `59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a` | `https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task` |
| `face_detector` | `b4578f35940bf5a1a655214a1cce5cab13eba73c1297cd78e1a04c2380b0152f` | `https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite` |
| `face_landmarker` | `64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff` | `https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task` |

</details>

### Offline & custom models

Bundle the model files with your app and import them once at startup — `importModel` verifies size + SHA256 and writes atomically, with no network and no `allow-download` permission. Arbitrary compatible `.task` bytes can be passed directly to `createTask({ modelBytes })`:

```ts
import { init, importModel, ensureModel, createTask } from "tauri-plugin-mediapipe";

await init();
const imported = await importModel("hand_landmarker", "/path/to/app/resources/hand_landmarker.task");
console.log(imported.path, imported.size);

await ensureModel("hand_landmarker", { download: false }); // now served from the local cache
const custom = await createTask("pose_landmarker", { modelBytes: customPoseTaskBytes });
```

- `importModel(name, sourcePath)` rejects with `MP_MODEL_CORRUPT` when the source size/SHA256 does not match the manifest, `MP_IO` when the source cannot be read, `MP_UNKNOWN_MODEL` for unknown model names, and `MP_INVALID_ARGUMENT` for an empty/non-string `sourcePath`. On success the cached bytes for `name` are forgotten.
- `createTask(kind, { modelBytes })` accepts a non-empty `Uint8Array` (useful for self-trained `.task` files or larger official variants). It skips the disk cache and `read_model` IPC, is never written to disk or the model-byte cache, and still needs the matching `kind`.
- Manually copying files into the directory `init()` reports as `modelsDir` (`<app_data_dir>/mediapipe/models`, keeping the manifest file names) still works.

### Model cache

```ts
import { init, listModels, downloadModel, removeModel, ensureModel } from "tauri-plugin-mediapipe";

const info = await init();
console.log(info.modelsDir, info.cached);          // absolute cache dir + verified model names

const models = await listModels();                 // manifest + cache state for all five models

await removeModel("gesture_recognizer");           // disk only; useful after MP_MODEL_CORRUPT
await ensureModel("gesture_recognizer");           // downloads it again if allowed

await downloadModel("hand_landmarker", {
  onProgress: ({ received, total }) => console.log(received, total),
});                                                // force re-download (needs allow-download)
```

`ensureModel` self-heals a corrupt cache: when downloads are allowed it removes the bad file and fetches it again instead of failing. `listModels().error` distinguishes `MP_MODEL_MISSING` from `MP_MODEL_CORRUPT`.

## Streams & live updates

`startStream(task, source, onResult, opts?)` runs a latest-frame-only RAF loop. Besides `onError`, `maxFps` and `signal` (shown above), streams can be paused, resumed, re-sourced, inspected and consumed as an async iterator:

```ts
import {
  updateTask, pauseStream, resumeStream, streamStats, setStreamSource, streamFrames,
} from "tauri-plugin-mediapipe";

// Hot-update thresholds / counts without reloading the model or switching IMAGE/VIDEO mode.
await updateTask(task, { numHands: 1, minHandDetectionConfidence: 0.7 });

pauseStream(task);                      // stops RAF; keeps VIDEO mode and task timestamps; false if no stream or already paused
resumeStream(task);                     // false if no stream or not paused
console.log(streamStats(task));         // { frames, skippedFrames, fps, avgProcessingMs, lastProcessingMs, lastResultAt, paused, lastError }
setStreamSource(task, anotherVideo);    // hot-swap source: resets video dedupe, keeps timestamps monotonic

// Async iterator over processed frames; shares the single-stream mutex with startStream.
for await (const { result, frameIndex, timestampMs, processingMs } of streamFrames(task, video, {
  maxFps: 24,
  latestOnly: true,                     // default; false buffers in order up to 64 frames
  // signal: abortSignal,
})) {
  if (frameIndex > 100) break;          // break/return() stops the stream and cleans up
  drawSkeleton(result.hands[0]?.landmarks ?? []);
}
```

- **`updateTask(task, options)`** takes `UpdateTaskOptions`, the hot-updatable subset of `CreateTaskOptions` (counts, thresholds and the face landmarker output switches). It uses MediaPipe `setOptions(partial)` only — it never reloads the model (`baseOptions`/`modelAssetBuffer` are not sent) and never switches between IMAGE and VIDEO mode. Options are validated first: null/non-object options, create-only fields (`delegate`, `warmup`, `cacheModelBytes`, `modelBytes`) or out-of-range/non-boolean values reject with `MP_INVALID_ARGUMENT`; closed tasks reject with `MP_TASK_CLOSED`.
- **`streamStats(task)`** returns live counters, or the final snapshot of the last stopped/failed stream for that task id (cached per id in a bounded map until the next stream starts or `dispose()`); it returns `null` if the task never streamed.
- **`streamFrames(task, source, opts?)`** starts on the first `next()` and ends normally on `break`/`return()`, `signal` abort, `stopStream(task)` or task close; frame/task errors reject `next()` with the matching `MediaPipeError` and clean up. A pre-aborted signal finishes immediately without starting. With `latestOnly: true` (default) unread intermediate results are dropped and counted in `skippedFrames`; with `latestOnly: false` results are buffered in order up to 64 frames, dropping the oldest beyond that.
- A task can have only one stream: while `startStream` is active, `streamFrames` (and a second `startStream`) rejects with `MP_STREAM_RUNNING`, and vice versa.

## Errors

Every rejection is a `MediaPipeError` with a stable `MP_*` code — branch on the code instead of parsing messages. `toMediaPipeError(e)` normalizes anything else.

| Code | Meaning |
|---|---|
| `MP_NOT_INITIALIZED` | `init()` has not been called (or the engine was disposed). |
| `MP_INIT_FAILED` | `init()` could not reach the Rust half or resolve the WASM runtime; safe to retry. |
| `MP_PERMISSION_DENIED` | A Tauri capability/permission rejected the command. |
| `MP_MODEL_MISSING` | Model not cached and download was not requested. |
| `MP_DOWNLOAD_NOT_ALLOWED` | Model not cached and the `mediapipe:allow-download` permission is missing. |
| `MP_MODEL_DOWNLOAD_FAILED` | The download failed or the downloaded bytes failed SHA256 verification. |
| `MP_MODEL_CORRUPT` | A locally cached file failed size/SHA256 verification, or an `importModel` source file did not match the manifest. `ensureModel` self-heals by re-downloading when allowed. |
| `MP_UNKNOWN_MODEL` | Not one of the five model names. |
| `MP_TASK_NOT_FOUND` / `MP_TASK_CLOSED` | Unknown task id / task already closed. |
| `MP_STREAM_RUNNING` | `processFrame` while that task is streaming, or a second stream for the same task. |
| `MP_STREAM_NOT_RUNNING` | Internal VIDEO-mode mismatch (not a stream pause). |
| `MP_INVALID_ARGUMENT` | An option or argument is invalid — see [Options](#options). Includes bad `modelBytes`/`sourcePath`, invalid stream options, an already-aborted `signal`, and create-only fields or invalid values passed to `updateTask`. |
| `MP_ENGINE_INIT_FAILED` | GPU **and** CPU delegates both failed to start. |
| `MP_IO` / `MP_UNKNOWN` | Filesystem failure / anything not normalized above. |

The full frozen list lives in [docs/api-stability.md §3](./docs/api-stability.md#3-mp_-error-codes).

## Platform support

| Platform | WebView | Status |
|---|---|---|
| macOS | WKWebView | **Verified** — Apple Silicon, GPU delegate: ~11 ms median per 640×480 static frame, ~55 fps stream (example probe); the M0 spike (VIDEO mode, 640×480, GPU/WebGL) measured 9 ms median / ~111 fps. Conditions: [docs/e2e-probe.md](./docs/e2e-probe.md), [ADR-0001](./docs/adr-0001-engine-path.md). |
| Windows | WebView2 (Chromium) | **Verified in CI** — acceptance probe passes on `windows-latest` (WebView2, CPU delegate, shared runner: ~74 ms per frame, ~14 fps). |
| Linux | WebKitGTK | **Experimental / not yet verified.** The probe runs under Xvfb with the CPU delegate as a **non-blocking experimental CI job** and currently fails: headless WebKitGTK has no WebGL context (`GLctx.activeTexture`), which MediaPipe still touches even on the CPU delegate. Windows remains the required E2E gate. |

The npm package ships both `vision_wasm_internal.*` and `vision_wasm_nosimd_internal.*`; `init()` probes WebAssembly SIMD and points MediaPipe at the matching build, so a WebView without SIMD still starts (GPU may fall back to CPU). Pass `{ wasmBasePath }` to serve the runtime from your own CDN.

Platform claims are backed by the acceptance probe in [`examples/hand-demo`](./examples/hand-demo) — see [docs/e2e-probe.md](./docs/e2e-probe.md) for coverage, how to run it, and what is still unverified.

## Permissions, privacy & CSP

- **Permissions.** `mediapipe:default` grants all disk-only operations: `init`, `ensure_model`, `read_model`, `list_models`, `remove_model`, `import_model`. `mediapipe:allow-download` is the only network permission; remove it for a fully offline app.
- **Privacy.** Inference runs entirely on-device; no frame ever leaves the machine. The only network access is the optional model download, guarded by `allow-download`. `importModel` and `createTask({ modelBytes })` work fully offline. `removeModel()` deletes only the cached model file; it never touches frames or logs.
- **CSP.** The example's `src-tauri/tauri.conf.json` sets `"csp": null` to keep the demo simple. A production app should not: MediaPipe compiles WebAssembly, so `script-src` needs `'wasm-unsafe-eval'` (plus Tauri IPC/asset sources). Minimal starting point:

```json
{
  "app": {
    "security": {
      "csp": "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' asset: http://asset.localhost blob: data:; media-src 'self' blob:; connect-src 'self' ipc: http://ipc.localhost"
    }
  }
}
```

Adjust `connect-src` if `init({ wasmBasePath })` serves the WASM files from your own origin/CDN, and keep `blob:` in `media-src`/`img-src` for camera or `canvas.captureStream()` frames. Model downloads happen in Rust, so they need no `connect-src` entry.

## Camera

The plugin does **inference only**. Opening the camera is the app's job, and on macOS the usual web approach is the fragile one:

| Approach | How | Caveats |
|---|---|---|
| Front-end `getUserMedia` | `navigator.mediaDevices.getUserMedia({ video: true })` → `<video>` | Simplest, but unreliable in WKWebView |
| Rust-side capture | `nokhwa` (or similar) → send frames to the plugin | Reliable on macOS; needs `NSCameraUsageDescription` in `Info.plist` |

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

## Development

| Requirement | Version / note |
|---|---|
| Rust | MSRV **1.92** (`rust-version` in `Cargo.toml`; required by the locked `tauri` 2.13.x); stable toolchain recommended |
| Node.js | **>= 18** declared in `engines`; CI and the example are tested on **Node 22** (Node 24 for the npm publish job) |
| Linux system libraries | `libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev` (add `xvfb xauth dbus-x11` for the headless probe) |
| Xcode command line tools | macOS only |

`examples/hand-demo` links `guest-js/` via `file:../../guest-js`; its `prepare` script runs `npm ci` + `npm run build` inside `guest-js/`, so installing the example also installs and builds the JS half. The commands below use POSIX shell syntax; on Windows use `$env:MP_PROBE="1"; npm run tauri dev` in PowerShell or `set MP_PROBE=1 && npm run tauri dev` in `cmd.exe` (`scripts/run-probe.mjs` works unchanged everywhere).

```bash
cargo test                                      # Rust half
cd guest-js && npm install && npm test          # build + unit tests (WASM copy included)
cd examples/hand-demo && npm install
npm run tauri dev                               # interactive demo
MP_PROBE=1 npm run tauri dev                    # automated acceptance run (PROBE_RESULT PASS/FAIL)
MP_PROBE=1 MP_PROBE_MODELS=1 npm run tauri dev  # also delete + re-download a model (needs network)

node examples/hand-demo/scripts/run-probe.mjs   # the same acceptance run as one command
```

`run-probe.mjs` is the entry point CI uses too: it installs, builds, runs the probe and turns the `PROBE_RESULT` line into an exit code (0 = PASS, 1 = FAIL, 2 = harness error, 3 = model/engine unavailable). On Linux it wraps the app in `xvfb-run` + `dbus-run-session` automatically. See [examples/hand-demo/README.md](./examples/hand-demo/README.md) for demo controls and template reuse, and [docs/e2e-probe.md](./docs/e2e-probe.md) for full probe details. Decision records live in [`docs/`](./docs); engine-path probes live in [`spike/`](./spike/README.md).

## License

MIT © 2026 dsjerry. Depends on [MediaPipe Tasks Vision](https://github.com/google-ai-edge/mediapipe) (Apache-2.0); the WASM runtime bundled in the npm package is redistributed under Apache-2.0 — see [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md). The `.task` model files are distributed by Google under their own terms and are not bundled with this plugin.
