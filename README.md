# tauri-plugin-mediapipe

[![Status: release candidate](https://img.shields.io/badge/status-release--candidate-orange)](./docs/releasing.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

**MediaPipe vision tasks for [Tauri v2](https://v2.tauri.app) — hand landmarks, gesture recognition, pose landmarks and face detection/landmarks, with the WASM wiring, model distribution and task lifecycle done for you.**

[English](./README.md) | [简体中文](./README.zh-CN.md)

> **Status: release candidate (`1.0.0-rc.1`).** The docs in this repository describe `main` at **`1.0.0-rc.1`**. `1.0.0-rc.1` is published to [crates.io](https://crates.io/crates/tauri-plugin-mediapipe) and to npm under the **`next`** dist-tag; `latest` still points at **`0.1.0-alpha.3`**, which **lacks the §5 model-management APIs** (`listModels`, `removeModel`, `downloadModel` and the self-healing `ensureModel`). Install `@next` / `--version 1.0.0-rc.1` for the surface documented here. Release notes: [CHANGELOG.md](./CHANGELOG.md) · frozen API surface: [docs/api-stability.md](./docs/api-stability.md) · release process: [docs/releasing.md](./docs/releasing.md). Implemented end to end and verified on macOS (Apple Silicon, WKWebView, GPU delegate): 21 landmarks per hand; sample measurements (conditions in [docs/e2e-probe.md](./docs/e2e-probe.md)) — ~11 ms median per 640×480 static frame, ~55 fps on a synthetic video stream; the M0 spike saw 9 ms median / ~111 fps under its own conditions ([ADR-0001](./docs/adr-0001-engine-path.md)). **Windows is verified** by the CI acceptance probe on `windows-latest` (WebView2, CPU delegate): 21 landmarks, correct gesture and lifecycle error codes, ~74 ms per frame / ~14 fps on a shared runner (see [docs/e2e-probe.md](./docs/e2e-probe.md)). **Linux is not verified yet** — the probe runs there but WebKitGTK has no WebGL context in a headless CI runner, so inference cannot start. Architecture: [ADR-0001](./docs/adr-0001-engine-path.md) (WASM in WebView).

## Why

Running [MediaPipe](https://ai.google.dev/edge/mediapipe) inside a Tauri app today means solving the same problems every time:

1. The WASM runtime, `.task` model files, asset paths and bundling rules inside the WebView are all manual work.
2. Model files range from 229,746 B (`blaze_face_short_range.tflite`) to 8,373,440 B (`gesture_recognizer.task`). Committing them bloats the repo; pulling them from a CDN breaks offline use.
3. `getUserMedia` is unreliable in WKWebView on macOS, so "just open the camera in JS" is not a plan.
4. Everyone re-implements the same init / task lifecycle / result parsing glue.

This plugin packages that glue so the app side stays a few lines of TypeScript.

## Scope

| In v1 | Not in v1 |
|---|---|
| `hand_landmarker`, `gesture_recognizer`, `pose_landmarker`, `face_detector`, `face_landmarker` | Training or custom model conversion (compatible bytes can still be loaded with `createTask({ modelBytes })`) |
| Static image and video-stream modes | Pose segmentation masks (not exposed) |
| Model download + SHA256 verification + local-first cache; inspect/remove cached models | AI Edge LLM inference; a non-Tauri web build (use official `@mediapipe/tasks-vision`) |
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
```

`npm install tauri-plugin-mediapipe@alpha` currently resolves to **`0.1.0-alpha.3`**, which does not have the §5 model-management APIs (`listModels`, `removeModel`, `downloadModel`) — use `@next` for the API documented here.

**Tracking `main` instead of a published version:** the Rust half works with `cargo add --git https://github.com/dsjerry/tauri-plugin-mediapipe tauri-plugin-mediapipe`, but the JS half **cannot** be installed with `npm install git+https://github.com/dsjerry/tauri-plugin-mediapipe.git`: the repository root has no `package.json`, and `guest-js/dist` is gitignored. Build the tarball locally instead:

```bash
cargo add --git https://github.com/dsjerry/tauri-plugin-mediapipe tauri-plugin-mediapipe
cd guest-js && npm ci && npm run build && npm pack   # → tauri-plugin-mediapipe-<version>.tgz
# then, in your app: npm install /path/to/tauri-plugin-mediapipe-<version>.tgz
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

Downloaded bytes are verified against the pinned SHA256 before anything is written to disk: a source whose bytes do not match is skipped and the next source is tried, and if **every** source fails the call rejects with `MP_MODEL_DOWNLOAD_FAILED`. A **locally cached** file that fails size or SHA256 verification instead yields `MP_MODEL_CORRUPT` (`ensureModel` self-heals it by removing the file and re-downloading when downloads are allowed).

Verification results are cached **per process**: a file whose on-disk state is unchanged (size, modification time, inode/change time) is hashed at most once per run, so repeated `ensureModel` / `createTask` calls do not re-hash 8 MB. The cache is not persisted, so a cold start re-verifies each cached model once (~4 ms per 8 MB model) — the digest is still checked on every process launch.

| Model | File | Size | SHA256 | Official URL |
|---|---|---|---|---|
| `hand_landmarker` | `hand_landmarker.task` | 7,819,105 B (≈ 7.5 MiB) | `fbc2a30080c3c557093b5ddfc334698132eb341044ccee322ccf8bcf3607cde1` | `https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task` |
| `gesture_recognizer` | `gesture_recognizer.task` | 8,373,440 B (≈ 8.0 MiB) | `97952348cf6a6a4915c2ea1496b4b37ebabc50cbbf80571435643c455f2b0482` | `https://storage.googleapis.com/mediapipe-models/gesture_recognizer/gesture_recognizer/float16/1/gesture_recognizer.task` |
| `pose_landmarker` | `pose_landmarker_lite.task` | 5,777,746 B (≈ 5.5 MiB) | `59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a` | `https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task` |
| `face_detector` | `blaze_face_short_range.tflite` | 229,746 B (≈ 224 KiB) | `b4578f35940bf5a1a655214a1cce5cab13eba73c1297cd78e1a04c2380b0152f` | `https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite` |
| `face_landmarker` | `face_landmarker.task` | 3,758,596 B (≈ 3.6 MiB) | `64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff` | `https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task` |

Official bucket URLs are version-pinned (`/float16/1/`, including `gesture_recognizer`, which used `/latest/` in older manifests). The models above are the official default builds (float16; pose is the lite variant).

To ship a fully offline app, bundle the model files with your app and import them once at startup with `importModel(name, resourcePath)` (disk only; verifies size + SHA256 atomically, no network or `allow-download` needed). Manually copying the files into the cache directory (`modelsDir` returned by `init()`, i.e. `<app_data_dir>/mediapipe/models`, keeping the manifest file names above) still works — see [Privacy & offline](#privacy--offline).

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

`mediapipe:default` grants everything that stays on disk (init, local model lookup, reading, importing bundled models with `importModel`, listing and removing cached models). `allow-download` is the only permission that lets the plugin touch the network — remove it and the app is fully offline. Task creation, inference and streams run inside the WebView and need no permission.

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
  warmup: true,                      // default true: run one dummy frame at creation
  cacheModelBytes: true,             // default true: keep the ~8 MB model bytes in memory for later tasks
});
// GPU → CPU fallback is automatic; `task.delegate` tells you what you got.
// First creation compiles shaders (several seconds cold, ~150 ms afterwards);
// `warmup: false` skips the dummy frame (task.warmupMs becomes 0).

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
}, {
  // Called when a frame throws; the stream stops afterwards.
  onError: (e) => console.error("stream failed", e),
  maxFps: 30,                                       // optional rate cap (default: unlimited)
  // signal: abortSignal,                             // optional: aborting the signal stops the stream
});

stopStream(task);                                   // returns false if nothing was running
```

The stream processes only the latest frame on each animation tick — nothing is queued, so a slow consumer never builds latency. `source` (`FrameSource`) can be an `HTMLVideoElement`, `HTMLCanvasElement`, `OffscreenCanvas`, `ImageBitmap`, `HTMLImageElement`, `ImageData` or `VideoFrame`. Optional `maxFps` caps the processing rate and `signal` stops the stream on abort (an already-aborted signal rejects `startStream` with `MP_INVALID_ARGUMENT`). While a task is streaming, `processFrame(task, …)` on the same task and a second `startStream(task, …)` both reject with `MP_STREAM_RUNNING` — call `stopStream` first.

### 4. Gesture recognizer — "Open_Palm", "Victory", "Thumb_Up", …

```ts
import { ensureModel, createTask, processFrame } from "tauri-plugin-mediapipe";

await ensureModel("gesture_recognizer");
const gesture = await createTask("gesture_recognizer", { numHands: 1 });

const result = await processFrame(gesture, bitmap);
console.log(result.gestures[0]?.categoryName, result.gestures[0]?.score); // e.g. "Open_Palm" 0.65
```

Several tasks (hand + gesture, or two of the same kind) can live at once; `dispose()` closes all of them and resets the engine state (a later `init()` starts fresh). `initInfo()` returns the last successful `init()` payload and `isInitialized()` reports whether `init()` has succeeded.

`numHands` must be an integer from 1 to 8; `warmup` and `cacheModelBytes` must be booleans — invalid options reject with `MP_INVALID_ARGUMENT`. Options apply per task kind: valid options a kind does not use are ignored. `numHands`/`numPoses`/`numFaces` are integers 1–8, confidence thresholds are numbers 0–1, and all boolean switches must be booleans — anything else rejects with `MP_INVALID_ARGUMENT`. `modelBytes` must be a non-empty `Uint8Array`; when supplied it takes precedence over `cacheModelBytes` and is never stored in the in-memory model-byte cache.

### 5. Model cache — inspect, force-download, remove

```ts
import { init, listModels, downloadModel, removeModel, ensureModel, importModel, createTask } from "tauri-plugin-mediapipe";

const info = await init();
console.log(info.modelsDir, info.cached);          // absolute cache dir + verified model names

const models = await listModels();                 // manifest + cache state
// [{ name, file, sha256, expectedSize, cached, actualSize, path, error }, …]

await removeModel("gesture_recognizer");           // disk only; useful after MP_MODEL_CORRUPT
await ensureModel("gesture_recognizer");           // downloads it again if allowed

await downloadModel("hand_landmarker", {
  onProgress: ({ received, total }) => console.log(received, total),
});                                                // force re-download (needs allow-download)

// Offline: import a model bundled with your app (disk only, SHA256-verified).
const imported = await importModel("hand_landmarker", "/app/resources/hand_landmarker.task");
console.log(imported.path, imported.size);

// Custom / larger compatible model bytes bypass the cache and read_model IPC.
const custom = await createTask("pose_landmarker", { modelBytes: customPoseTaskBytes });
```

`ensureModel` self-heals a corrupt cache: when downloads are allowed it removes the bad file and fetches it again instead of failing. `listModels().error` distinguishes `MP_MODEL_MISSING` from `MP_MODEL_CORRUPT`.

`importModel(name, sourcePath)` copies a locally bundled manifest model file into the cache after verifying its size and SHA256 and writing it atomically; it never touches the network (no `allow-download` needed). It rejects with `MP_MODEL_CORRUPT` when the source size/SHA256 does not match, `MP_IO` when the source cannot be read, and `MP_UNKNOWN_MODEL` for unknown model names. `createTask(kind, { modelBytes })` accepts a non-empty `Uint8Array` directly, skipping the disk cache and `read_model` IPC (useful for offline/self-trained `.task` files or larger official variants); it is not written to disk or the in-memory model cache and still needs the matching `kind`.

### 6. Pose landmarks — 33 points per pose

```ts
import { ensureModel, createTask, processFrame } from "tauri-plugin-mediapipe";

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

The official `pose_landmarker_lite` model is used. Pose segmentation masks are not exposed in this release (`outputSegmentationMasks` is fixed to `false`).

### 7. Face detector — bounding boxes + keypoints

```ts
import { ensureModel, createTask, processFrame } from "tauri-plugin-mediapipe";

await ensureModel("face_detector");
const detector = await createTask("face_detector", {
  minFaceDetectionConfidence: 0.5,   // mapped to MediaPipe minDetectionConfidence
  minFaceSuppressionThreshold: 0.3,  // mapped to MediaPipe minSuppressionThreshold
});

const detectionResult = await processFrame(detector, bitmap);
for (const detection of detectionResult.detections) {
  console.log(detection.boundingBox);          // { originX, originY, width, height, angle? }
  console.log(detection.categories[0]);        // { index, categoryName, displayName?, score }
  console.log(detection.keypoints);            // normalized keypoints ({x, y, z: 0})
}
```

### 8. Face landmarker — 478 landmarks, blendshapes, transformation matrix

```ts
import { ensureModel, createTask, processFrame } from "tauri-plugin-mediapipe";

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
console.log(first?.transformationMatrix);     // 16 numbers from MediaPipe Matrix.data (not transposed), or undefined
```

All five models work with the same `processFrame` / `startStream` lifecycle, GPU→CPU fallback, warm-up, model-byte cache and option validation described above.

### 9. Live task updates, stream controls and async iteration

```ts
import {
  updateTask, pauseStream, resumeStream, streamStats, setStreamSource, streamFrames,
} from "tauri-plugin-mediapipe";

// Change thresholds / counts on a live task without reloading the model or switching mode.
await updateTask(task, { numHands: 1, minHandDetectionConfidence: 0.7 });

// Control a running callback stream.
pauseStream(task);                      // stops RAF; keeps VIDEO mode and task timestamps; false if no stream/paused
resumeStream(task);                     // false if no stream or not paused
console.log(streamStats(task));         // { frames, skippedFrames, fps, avgProcessingMs, lastProcessingMs, lastResultAt, paused, lastError }
setStreamSource(task, anotherVideo);    // hot-swap source: resets video dedupe, keeps timestamps monotonic

// Async iterator over processed frames (same stream mutex as startStream).
for await (const { result, frameIndex, timestampMs, processingMs } of streamFrames(task, video, {
  maxFps: 24,
  latestOnly: true,                     // default; false buffers in order up to 64 frames
  // signal: abortSignal,
})) {
  if (frameIndex > 100) break;          // break/return() stops the stream
  drawSkeleton(result.hands[0]?.landmarks ?? []);
}
```

`updateTask` takes `UpdateTaskOptions`, the hot-updatable subset of `CreateTaskOptions` (counts, thresholds and face-landmarker output switches). It uses MediaPipe `setOptions(partial)` only — it never reloads the model (`baseOptions`/`modelAssetBuffer` are not sent) and never switches between IMAGE and VIDEO mode. Options are validated first: null/non-object options, create-only fields (`delegate`, `warmup`, `cacheModelBytes`, `modelBytes`) or out-of-range/non-boolean values reject with `MP_INVALID_ARGUMENT`; closed tasks reject with `MP_TASK_CLOSED`.

`streamStats` returns the live counters (or the final snapshot of the last stopped/failed stream for that task id, cached per id in a bounded map until the next stream starts or `dispose()`); it returns `null` if the task never streamed. `streamFrames` starts on the first `next()` and ends normally on `break`/`return()`, `signal` abort, `stopStream(task)` or task close; frame/task errors reject `next()` with the matching `MediaPipeError` and clean up. A pre-aborted signal finishes immediately without starting. While a task has a stream, a second `startStream`/`streamFrames` rejects with `MP_STREAM_RUNNING`.

### Errors

Every rejection carries a stable code with the `MP_` prefix, so you can branch on it without parsing messages:

| Code | Meaning |
|---|---|
| `MP_NOT_INITIALIZED` | `init()` was not called |
| `MP_INIT_FAILED` | `init()` could not reach the Rust half or resolve the WASM runtime; safe to retry |
| `MP_PERMISSION_DENIED` | A Tauri capability/permission rejected the command |
| `MP_MODEL_MISSING` | Model not cached and download was not requested |
| `MP_DOWNLOAD_NOT_ALLOWED` | Model not cached and the `allow-download` permission is missing |
| `MP_MODEL_DOWNLOAD_FAILED` | Every source failed (repo release, then official bucket), including downloaded bytes that failed SHA256 verification |
| `MP_MODEL_CORRUPT` | A locally cached file failed the size/SHA256 check, or an `importModel` source file's size/SHA256 does not match the manifest — `ensureModel` self-heals by re-downloading when allowed, or remove the file yourself |
| `MP_UNKNOWN_MODEL` | Not one of `hand_landmarker` / `gesture_recognizer` / `pose_landmarker` / `face_detector` / `face_landmarker` |
| `MP_TASK_NOT_FOUND` / `MP_TASK_CLOSED` | Unknown id / task already closed |
| `MP_STREAM_RUNNING` | `processFrame` while that task is streaming, or a second stream for the same task |
| `MP_STREAM_NOT_RUNNING` | Internal VIDEO-mode mismatch (not a stream pause) |
| `MP_INVALID_ARGUMENT` | An option is invalid: `numHands` / `numPoses` / `numFaces` (integers 1–8), `delegate`, any confidence threshold (0–1), a non-boolean flag (`warmup`, `cacheModelBytes`, `outputFaceBlendshapes`, `outputFacialTransformationMatrixes`), a `modelBytes` value that is not a non-empty `Uint8Array`, an empty/non-string `importModel` `sourcePath`, invalid `startStream`/`streamFrames` options (`maxFps`, `latestOnly`, `signal`), an already-aborted `signal` passed to `startStream`, or `updateTask` options that are null/non-object, contain create-only fields (`delegate`, `warmup`, `cacheModelBytes`, `modelBytes`) or have invalid values |
| `MP_ENGINE_INIT_FAILED` | GPU **and** CPU delegates both failed to start |
| `MP_IO` / `MP_UNKNOWN` | Filesystem failure / anything not normalized above |

All rejections are `MediaPipeError` instances with `.code`; `toMediaPipeError(e)` normalizes anything else. The full frozen list lives in [docs/api-stability.md §3](./docs/api-stability.md#3-mp_-error-codes).

## Platform notes

| Platform | WebView | Notes |
|---|---|---|
| macOS | WKWebView | **Verified** — Apple Silicon, GPU delegate, example probe: ~11 ms median per 640×480 static frame, ~55 fps stream; the M0 spike (VIDEO mode, 640×480, GPU/WebGL) measured 9 ms median / ~111 fps. Sample measurements, conditions in [docs/e2e-probe.md](./docs/e2e-probe.md) and [ADR-0001](./docs/adr-0001-engine-path.md) |
| Windows | WebView2 (Chromium) | **Verified in CI** — the acceptance probe passes on `windows-latest` (WebView2, CPU delegate, shared runner: ~74 ms per frame, ~14 fps) |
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
- To ship a fully offline app: bundle the model files with your app and import them once at startup with `importModel(name, resourcePath)` (for example the path to a Tauri resource/bundle file). The Rust side verifies the file's size and SHA256 against the pinned manifest and writes it atomically, with no network access and without `mediapipe:allow-download`:

  ```ts
  import { init, importModel, ensureModel, createTask } from "tauri-plugin-mediapipe";
  await init();
  await importModel("hand_landmarker", "/path/to/app/resources/hand_landmarker.task");
  await ensureModel("hand_landmarker", { download: false }); // now served from the local cache
  const task = await createTask("hand_landmarker");
  ```

  Manually copying the files into the directory `init()` reports as `modelsDir` (`<app_data_dir>/mediapipe/models`, keeping the manifest file names `hand_landmarker.task`, `gesture_recognizer.task`, `pose_landmarker_lite.task`, `blaze_face_short_range.tflite`, `face_landmarker.task`) still works. For arbitrary compatible `.task` files (custom or larger official variants), pass the bytes directly to `createTask(kind, { modelBytes })`; that skips the disk cache and `read_model` IPC.
- `removeModel()` deletes only the cached model file; it never touches frames or logs.

## Prerequisites

| Requirement | Version / note |
|---|---|
| Rust | MSRV **1.77** (`rust-version` in `Cargo.toml`); stable toolchain recommended |
| Node.js | **>= 18** is the package's declared `engines` floor; CI and the example are tested on **Node 22** (Node 24 for the npm publish job) |
| Linux system libraries | `libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev` (Tauri v2 build deps; add `xvfb xauth dbus-x11` for the headless probe) |
| Xcode command line tools | macOS only |

`examples/hand-demo` is linked to this repository's `guest-js/` through `file:../../guest-js`, and its `prepare` script runs `npm ci` + `npm run build` **inside `guest-js/`** automatically. Installing the example therefore also installs and builds the JS half of the plugin — expect the first `npm ci` in `examples/hand-demo` to take longer.

Environment variables in the commands below use POSIX shell syntax (`MP_PROBE=1 npm run …`). On Windows, use `$env:MP_PROBE="1"; npm run tauri dev` in PowerShell or `set MP_PROBE=1 && npm run tauri dev` in `cmd.exe`; `scripts/run-probe.mjs` works unchanged everywhere.

### Content Security Policy (CSP)

The example's `src-tauri/tauri.conf.json` sets `"csp": null` to keep the demo simple. A production app should not: MediaPipe compiles WebAssembly, so the CSP needs `'wasm-unsafe-eval'` in `script-src` (plus the Tauri IPC/asset sources). A minimal starting point:

```json
{
  "app": {
    "security": {
      "csp": "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' asset: http://asset.localhost blob: data:; media-src 'self' blob:; connect-src 'self' ipc: http://ipc.localhost"
    }
  }
}
```

Adjust `connect-src` if `init({ wasmBasePath })` serves the WASM files from your own origin/CDN, and add `blob:` to `media-src`/`img-src` if you feed frames from a camera or `canvas.captureStream()`. The plugin downloads models in Rust, so model downloads do not need a `connect-src` entry for the model hosts.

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

See [examples/hand-demo/README.md](./examples/hand-demo/README.md) for the demo's controls, the `MP_PROBE*` variables and how to reuse it as a template.

`run-probe.mjs` is the entry point CI uses too: it installs, builds, runs the probe and turns the `PROBE_RESULT` line into an exit code (0 = PASS, 1 = FAIL, 2 = harness error, 3 = model/engine unavailable). On Linux it wraps the app in `xvfb-run` + `dbus-run-session` automatically. Full details: [docs/e2e-probe.md](./docs/e2e-probe.md).

The example links both halves from the repo (`path` / `file:`), so nothing needs publishing first. Decision records live in [`docs/`](./docs); the engine-path probes behind them in [`spike/`](./spike/README.md).

## License

MIT © 2026 dsjerry. Depends on [MediaPipe Tasks Vision](https://github.com/google-ai-edge/mediapipe) (Apache-2.0); the WASM runtime bundled in the npm package is redistributed under Apache-2.0 — see [guest-js/THIRD_PARTY_NOTICES.md](./guest-js/THIRD_PARTY_NOTICES.md). The `.task` model files are distributed by Google under their own terms and are not bundled with this plugin.
