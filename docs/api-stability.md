# API stability — the frozen 1.0 surface

This document is the contract of `tauri-plugin-mediapipe` as of **1.0.0-rc.2**.

Upgrading from `0.1.0-alpha.3`? See the
[migration guide](./migration-0.1.0-alpha.3-to-1.0.md).

Every item below is marked with one of three states:

| Marker | Meaning |
| --- | --- |
| **frozen** | Part of the 1.0 public contract. The name, the argument shape and the result shape will not change in 1.x. Additions are allowed; removals or semantic changes require a new major version. |
| **experimental** | Usable, but the exact shape may still change in a minor release. Callers must not depend on the details. |
| **internal** | Implementation detail. It exists in the tree, it may be called by the other half of the plugin, but it is **not** a supported entry point. It can change or disappear in any release without a major version bump. |

Counts of the frozen surface: **23 npm runtime exports** (21 functions + 2 values),
**35 exported TypeScript types**, **16 `MP_*` error codes**, **17 permission
identifiers** (16 command permissions + 1 permission set), **7 Rust commands**.
The five manifest models are `hand_landmarker`, `gesture_recognizer`,
`pose_landmarker`, `face_detector` and `face_landmarker`; their official bucket
URLs are version-pinned (`/float16/1/`).

---

## 1. npm runtime exports (`tauri-plugin-mediapipe`)

Source: `guest-js/src/index.ts`. All 23 runtime exports are **frozen**.

| Export | State | Signature | Result / notes |
| --- | --- | --- | --- |
| `init` | frozen | `init(opts?: InitOptions): Promise<InitInfo>` | Loads the WASM runtime, creates the model cache dir. Idempotent; a failed init can be retried. `dispose()` resets engine state so `init()` can be called again. |
| `initInfo` | frozen | `initInfo(): InitInfo` | Payload of the last successful `init()`; empty before init and after `dispose()`. |
| `isInitialized` | frozen | `isInitialized(): boolean` | `true` after a successful `init()`; `false` before init and after `dispose()`. |
| `ensureModel` | frozen | `ensureModel(name: ModelName, opts?: EnsureModelOptions): Promise<ModelStatus>` | Local copy wins; a corrupt cache is removed and re-downloaded when downloads are allowed. Rejects `MP_MODEL_MISSING` / `MP_MODEL_CORRUPT` when `opts.download === false`. |
| `downloadModel` | frozen | `downloadModel(name: ModelName, opts?: DownloadModelOptions): Promise<ModelStatus>` | Forces a download, replacing a cached copy. Requires `mediapipe:allow-download`. |
| `listModels` | frozen | `listModels(): Promise<ModelEntry[]>` | Manifest + cache status for every known model. Disk only. |
| `removeModel` | frozen | `removeModel(name: ModelName): Promise<RemoveModelResult>` | Deletes a cached model. Disk only. |
| `importModel` | frozen | `importModel(name: ModelName, sourcePath: string): Promise<ImportResult>` | Copies a locally bundled manifest model file (`.task`/`.tflite`) into the cache after verifying its size and SHA256; disk only, no network and no `allow-download` needed. Rejects `MP_MODEL_CORRUPT` when the source size/SHA256 does not match, `MP_IO` when the source cannot be read, `MP_UNKNOWN_MODEL` for unknown model names, and `MP_INVALID_ARGUMENT` for an empty/non-string `sourcePath`. On success the cached bytes for `name` are forgotten. |
| `createTask` | frozen | `createTask<K extends ModelName>(kind: K, opts?: CreateTaskOptions): Promise<Task<K>>` | Creates a task; the model must already be cached unless `opts.modelBytes` supplies compatible bytes directly (skipping the cache and `read_model` IPC). GPU falls back to CPU automatically. |
| `processFrame` | frozen | `processFrame<K extends ModelName>(task: Task<K> \| string, frame: FrameSource): Promise<ResultFor<K>>` | One frame in IMAGE mode. Rejects `MP_STREAM_RUNNING` if the task is streaming. |
| `updateTask` | frozen | `updateTask(task: Task \| string, options: UpdateTaskOptions): Promise<void>` | Live option update through MediaPipe `setOptions(partial)`; never reloads the model (`baseOptions`/`modelAssetBuffer` are not sent) and never switches running mode. Options are validated first (non-object/null, create-only fields and invalid values reject `MP_INVALID_ARGUMENT`); closed tasks reject `MP_TASK_CLOSED`. Task lookup matches `processFrame` (`MP_NOT_INITIALIZED` before `init()`, `MP_TASK_NOT_FOUND` for unknown ids). `Entry.config` is updated only after `setOptions()` succeeds. |
| `startStream` | frozen | `startStream<K extends ModelName>(task: Task<K> \| string, source: FrameSource, onResult: (r: ResultFor<K>) => void, opts?: StartStreamOptions): Promise<void>` | Latest-frame-only RAF loop. |
| `stopStream` | frozen | `stopStream(task: Task \| string): boolean` | `false` when no stream was running. |
| `pauseStream` | frozen | `pauseStream(task: Task \| string): boolean` | Stops RAF scheduling for a running stream while keeping VIDEO mode and the task-wide timestamp; `false` when there is no stream or it is already paused. |
| `resumeStream` | frozen | `resumeStream(task: Task \| string): boolean` | Resumes a paused stream with monotonic timestamps and no extra `setOptions` call; `false` when there is no stream or it is not paused. |
| `streamStats` | frozen | `streamStats(task: Task \| string): StreamStats \| null` | Snapshot of the running stream, or the final snapshot of the last stopped/failed stream for that task id (bounded cache, cleared on the next start for that task and on `dispose()`); `null` if the task never streamed. |
| `setStreamSource` | frozen | `setStreamSource(task: Task \| string, source: FrameSource): boolean` | Hot-swaps a running stream's frame source, resets that source's video-time dedupe state and keeps task timestamps monotonic; `false` when there is no stream. |
| `streamFrames` | frozen | `streamFrames<K extends ModelName>(task: Task<K> \| string, source: FrameSource, opts?: StreamFramesOptions): AsyncIterableIterator<FrameResult<K>>` | Async iterator sharing the single-stream registry/mutex with `startStream`. Starts on the first `next()`; `break`/`return()`, `signal` abort, `stopStream()` and task close end iteration normally; frame/task errors reject `next()` with the corresponding `MediaPipeError` and clean up. `latestOnly` defaults to `true` (keep only latest unread result, dropped ones count in `skippedFrames`); `false` buffers in order up to 64 frames, dropping the oldest (also counted). A pre-aborted signal finishes immediately without starting. |
| `closeTask` | frozen | `closeTask(task: Task \| string): Promise<void>` | Later calls with the same id reject with `MP_TASK_CLOSED`. |
| `dispose` | frozen | `dispose(): Promise<void>` | Closes every task and stream and resets engine state (fileset, init state, model-byte cache); `init()` may be called again afterwards. |
| `ErrorCodes` | frozen | `Record<string, "MP_*">` | The stable error-code table (section 3). |
| `MediaPipeError` | frozen | `class MediaPipeError extends Error { readonly code: ErrorCode }` | Every rejection thrown by this package is a `MediaPipeError`; `message` is prefixed with the code. |
| `toMediaPipeError` | frozen | `toMediaPipeError(e: unknown): MediaPipeError` | Normalizes anything thrown by `invoke()` or the engine. |

### Live updates and stream controls (1.x additions)

`updateTask` validates its options before touching MediaPipe and maps only the
supplied, kind-applicable fields to a partial `setOptions()` object (for
example `face_detector` maps `minFaceDetectionConfidence` →
`minDetectionConfidence` and `minFaceSuppressionThreshold` →
`minSuppressionThreshold`). `baseOptions`, `modelAssetBuffer` and `runningMode`
are never sent, so the model is not reloaded and IMAGE/VIDEO mode is preserved.
The task's stored config is merged only after `setOptions()` resolves; a
rejected `setOptions()` leaves it unchanged and produces a normalized
`MediaPipeError`.

The stream controls extend the existing `startStream`/`stopStream` signatures
without changing them. `pauseStream`/`resumeStream` keep VIDEO mode and the
task-wide monotonic timestamp; `setStreamSource` resets the video-time dedupe
state of the new source without rewinding timestamps. `streamStats` returns a
snapshot of the live stream, or of the last stopped/failed stream for that task
id (a bounded per-task-id cache that is cleared when a new stream starts for
that id and on `dispose()`). `streamFrames` returns a lazy async iterator that
shares the single-stream registry and scheduler with `startStream`; its first
`next()` starts the stream and reports initialization/option/task errors as
rejected promises. Breaking out of the loop, aborting its signal, calling
`stopStream` or closing the task ends iteration normally; a frame/task error
rejects `next()` with the corresponding `MediaPipeError` and cleans up the
stream.

### Exported TypeScript types (`export type * from "./types.js"` plus `ErrorCode`)

All 35 types are **frozen** (newer result/option/stream types were added in
1.x; additions are allowed, removals or semantic changes require 2.0).

| Type | State | Shape |
| --- | --- | --- |
| `ErrorCode` | frozen | `(typeof ErrorCodes)[keyof typeof ErrorCodes]` — re-exported from the package root (`export type { ErrorCode } from "./errors.js"`), so the union of the stable `MP_*` codes is directly importable |
| `ModelName` | frozen | `"hand_landmarker" \| "gesture_recognizer" \| "pose_landmarker" \| "face_detector" \| "face_landmarker"` |
| `Delegate` | frozen | `"GPU" \| "CPU"` |
| `Landmark` | frozen | `{ x: number; y: number; z: number; visibility?: number; presence?: number }` — `visibility`/`presence` are copied when MediaPipe provides them and omitted otherwise (hand results stay `{ x, y, z }` when absent) |
| `HandLandmarks` | frozen | `{ handedness: string; handednessScore: number; landmarks: Landmark[]; worldLandmarks: Landmark[] }` — 21 landmarks each |
| `Gesture` | frozen | `{ categoryName: string; score: number; handIndex: number }` |
| `HandResult` | frozen | `{ hands: HandLandmarks[] }` |
| `GestureResult` | frozen | `HandResult & { gestures: Gesture[] }` |
| `Pose` | frozen | `{ landmarks: Landmark[]; worldLandmarks: Landmark[] }` — 33 normalized + 33 world landmarks; pose segmentation masks are not exposed |
| `PoseResult` | frozen | `{ poses: Pose[] }` |
| `BoundingBox` | frozen | `{ originX: number; originY: number; width: number; height: number; angle?: number }` |
| `Category` | frozen | `{ index: number; categoryName: string; displayName?: string; score: number }` — `displayName` is present only when MediaPipe returns a non-empty one |
| `Detection` | frozen | `{ boundingBox: BoundingBox; categories: Category[]; keypoints: Landmark[] }` — keypoints are normalized 2D points (`z` is `0`; `visibility`/`presence` kept when present) |
| `DetectionResult` | frozen | `{ detections: Detection[] }` |
| `Blendshape` | frozen | `{ categoryName: string; score: number; index: number }` |
| `Face` | frozen | `{ landmarks: Landmark[]; blendshapes?: Blendshape[]; transformationMatrix?: number[] }` — 478 landmarks; 52 blendshapes; `transformationMatrix` is 16 numbers copied verbatim from MediaPipe `Matrix.data` (4×4 flattened in MediaPipe's own order; not transposed or reordered); both optionals are omitted when the corresponding output switch is `false` |
| `FaceResult` | frozen | `{ faces: Face[] }` |
| `ResultFor<K>` | frozen | `hand_landmarker`→`HandResult`, `gesture_recognizer`→`GestureResult`, `pose_landmarker`→`PoseResult`, `face_detector`→`DetectionResult`, `face_landmarker`→`FaceResult` |
| `FrameSource` | frozen | `HTMLVideoElement \| HTMLCanvasElement \| OffscreenCanvas \| ImageBitmap \| HTMLImageElement \| ImageData \| VideoFrame` |
| `UpdateTaskOptions` | frozen | `{ numHands?; numPoses?; numFaces?; minHandDetectionConfidence?; minHandPresenceConfidence?; minPoseDetectionConfidence?; minPosePresenceConfidence?; minFaceDetectionConfidence?; minFacePresenceConfidence?; minFaceSuppressionThreshold?; minTrackingConfidence?; outputFaceBlendshapes?; outputFacialTransformationMatrixes? }` — hot-updatable subset of `CreateTaskOptions`; excludes `delegate`, `warmup`, `cacheModelBytes` and `modelBytes` (passing a create-only field at runtime rejects `MP_INVALID_ARGUMENT`). Counts are integers 1–8, thresholds 0–1 and booleans must be booleans; per-kind applicability matches `CreateTaskOptions` (unused valid options are ignored) |
| `CreateTaskOptions` | frozen | `{ delegate?; warmup?; cacheModelBytes?; modelBytes?: Uint8Array; minTrackingConfidence?; numHands?; minHandDetectionConfidence?; minHandPresenceConfidence?; numPoses?; minPoseDetectionConfidence?; minPosePresenceConfidence?; numFaces?; minFaceDetectionConfidence?; minFacePresenceConfidence?; minFaceSuppressionThreshold?; outputFaceBlendshapes?; outputFacialTransformationMatrixes? }` — per-kind applicability is documented in `types.ts`; valid options a kind does not use are ignored, counts must be integers 1–8, thresholds 0–1 and booleans must be booleans (otherwise `MP_INVALID_ARGUMENT`). `modelBytes` must be a non-empty `Uint8Array`; it bypasses the disk cache and `read_model` IPC, takes precedence over `cacheModelBytes`, and is never stored in the in-memory model-byte cache. |
| `Task<K>` | frozen | `{ readonly id: string; readonly kind: K; readonly delegate: Delegate; readonly numHands: number; readonly warmupMs: number; readonly closed: boolean }` — `numHands` is `0` for pose/face tasks, which do not track hands |
| `DownloadProgress` | frozen | `{ name: ModelName; received: number; total: number }` |
| `ModelStatus` | frozen | `{ name: ModelName; status: "cached" \| "downloaded"; source: "release" \| "official" \| null; path: string; size: number }` |
| `ModelEntry` | frozen | `{ name: ModelName; file: string; sha256: string; expectedSize: number; cached: boolean; actualSize: number \| null; path: string; error: ErrorCode \| null }` |
| `RemoveModelResult` | frozen | `{ name: ModelName; removed: boolean; path: string }` |
| `ImportResult` | frozen | `{ name: ModelName; path: string; size: number }` — final cached path and verified size after `importModel` |
| `InitInfo` | frozen | `{ version: string; modelsDir: string; cached: ModelName[]; models: ModelEntry[] }` — `version` is the **Rust crate** version |
| `EnsureModelOptions` | frozen | `{ download?: boolean; onProgress?: (p: DownloadProgress) => void }` |
| `DownloadModelOptions` | frozen | `{ onProgress?: (p: DownloadProgress) => void }` |
| `InitOptions` | frozen | `{ wasmBasePath?: string }` |
| `StartStreamOptions` | frozen | `{ onError?: (e: unknown) => void; maxFps?: number; signal?: AbortSignal }` |
| `StreamStats` | frozen | `{ frames: number; skippedFrames: number; fps: number; avgProcessingMs: number; lastProcessingMs: number; lastResultAt: number \| null; paused: boolean; lastError: MediaPipeError \| null }` — `frames` counts processed/delivered frames; `skippedFrames` counts ticks skipped due to no new frame, `maxFps`, pause, plus iterator results dropped by `latestOnly`/the 64-frame buffer cap; `fps` is the processed count in the last ~1 s window; timings are measured around `detectVideo`; `lastResultAt` is the `performance.now()` time of the last successful result |
| `StreamFramesOptions` | frozen | `{ maxFps?: number; signal?: AbortSignal; latestOnly?: boolean }` — `latestOnly` defaults to `true`; `maxFps` must be a positive finite number and `latestOnly` a boolean (else first `next()` rejects `MP_INVALID_ARGUMENT`) |
| `FrameResult<K>` | frozen | `{ result: ResultFor<K>; timestampMs: number; frameIndex: number; processingMs: number }` — `frameIndex` is 0-based; `timestampMs` is the monotonic timestamp passed to `detectVideo`; `processingMs` is the frame's `detectVideo` time |

> **`ErrorCode` is exported from the package root.** The type is defined in
> `guest-js/src/errors.ts` and re-exported by `guest-js/src/index.ts`
> (`export type { ErrorCode } from "./errors.js";`). It is a type-only export —
> the runtime exports are the 23 values and functions listed above. Two guards keep it from disappearing again:
> `guest-js/test/types/export-surface.ts` (a `tsc --noEmit` fixture that fails
> to compile if the export is dropped, wired into `npm test` via
> `npm run check:types`) and `guest-js/test/errorcode.test.mjs` (asserts the
> generated `dist/index.d.ts` re-exports `ErrorCode`).

### Progress event

| Item | State | Value |
| --- | --- | --- |
| `mediapipe://model-progress` | frozen | Tauri event carrying a `DownloadProgress` payload; fired by the Rust side while a model is downloaded. |

---

## 2. Rust commands

Source: `src/commands.rs`, registered in `src/lib.rs`. All 7 commands are
**frozen**: the command name (as used in `plugin:mediapipe|<name>`) and the
argument and result shapes will not change in 1.x.

| Command | State | Arguments | Result |
| --- | --- | --- | --- |
| `init` | frozen | none | `{ version: string, modelsDir: string, cached: string[], models: ModelEntry[] }` — camelCase on the wire |
| `ensure_model` | frozen | `name: string` | `{ name, status: "cached", source: null, path, size }` — local only, never touches the network |
| `download_model` | frozen | `name: string, force?: boolean` | `{ name, status: "cached" \| "downloaded", source: "release" \| "official" \| null, path, size }` |
| `read_model` | frozen (command) / **internal** (for JS callers) | `name: string` | raw model bytes as an `ArrayBuffer`; the bytes are SHA256-verified before they are returned |
| `list_models` | frozen | none | `ModelEntry[]` — disk only |
| `remove_model` | frozen | `name: string` | `{ name, removed: boolean, path }` — disk only |
| `import_model` | frozen | `name: string, sourcePath: string` | `{ name, path, size }` — copies a local source file into the cache after verifying its size and SHA256 atomically; disk only, no network |

`ModelEntry` on the wire: `{ name, file, sha256, expectedSize, cached, actualSize, path, error }`,
where `error` is `null` or one of `MP_MODEL_MISSING` / `MP_MODEL_CORRUPT`.

### Rust-side items that are *not* part of the contract

| Item | State | Note |
| --- | --- | --- |
| `tauri_plugin_mediapipe::init()` | frozen | The plugin builder. Takes no arguments; the generic `R: Runtime` is inferred. |
| `tauri_plugin_mediapipe::PLUGIN_NAME` | frozen | `"mediapipe"` — the capability permission prefix is `mediapipe:`. |
| `tauri_plugin_mediapipe::MpError` / `MpResult` | frozen | Serializes to `{ code, message }`; `code` is one of the `MP_*` strings. |
| `tauri_plugin_mediapipe::ModelInfo` | frozen | The Rust manifest entry: `{ name, file, sha256, size, official_url }`. |
| `tauri_plugin_mediapipe::models` module | internal | The manifest table, download and verification internals. |
| `tauri_plugin_mediapipe::error` module | internal | The code constants are internal; the `MP_*` *strings* are frozen (section 3). |
| `tauri_plugin_mediapipe::commands` module | internal | The command functions are reachable through the IPC handler, not as Rust items. |

---

## 3. `MP_*` error codes

Source: `guest-js/src/errors.ts`. All 16 codes are **frozen** — the strings
never change, and no code is removed in 1.x. `ErrorCode` is the union of the
values below.

| Code | State | Raised by | Meaning |
| --- | --- | --- | --- |
| `MP_NOT_INITIALIZED` | frozen | guest | `init()` has not been called (or the Rust side has no cache dir yet). |
| `MP_INIT_FAILED` | frozen | guest | The WASM runtime could not be loaded, or the `init` IPC call failed. |
| `MP_MODEL_MISSING` | frozen | Rust | The model is not in the local cache. |
| `MP_MODEL_CORRUPT` | frozen | Rust | A locally cached file failed the size/SHA256 check, or an `importModel` source file's size/SHA256 does not match the manifest — nothing is treated as cached and a failed import writes nothing. `ensureModel` removes it and re-downloads when downloads are allowed. |
| `MP_MODEL_DOWNLOAD_FAILED` | frozen | Rust | Every download source failed, including downloaded bytes that failed SHA256 verification. |
| `MP_DOWNLOAD_NOT_ALLOWED` | frozen | guest | The download was refused: add `mediapipe:allow-download` or pre-place the file. |
| `MP_UNKNOWN_MODEL` | frozen | Rust | The model name is not in the manifest (`hand_landmarker`, `gesture_recognizer`, `pose_landmarker`, `face_detector`, `face_landmarker`). |
| `MP_TASK_NOT_FOUND` | frozen | guest | No task with that id exists. |
| `MP_TASK_CLOSED` | frozen | guest | The task was closed. |
| `MP_STREAM_NOT_RUNNING` | frozen | guest | The task is not in VIDEO mode. |
| `MP_STREAM_RUNNING` | frozen | guest | The task already has a stream / is streaming. |
| `MP_INVALID_ARGUMENT` | frozen | guest | An option is invalid: a count (`numHands` / `numPoses` / `numFaces`, integers 1–8), `delegate`, any confidence threshold (0–1), a non-boolean flag (`warmup`, `cacheModelBytes`, `outputFaceBlendshapes`, `outputFacialTransformationMatrixes`), a `modelBytes` value that is not a non-empty `Uint8Array`, an empty/non-string `importModel` `sourcePath`, invalid `startStream`/`streamFrames` options (`maxFps`, `latestOnly`, `signal`), an already-aborted `signal` passed to `startStream`, or `updateTask` options that are null/non-object, contain create-only fields (`delegate`, `warmup`, `cacheModelBytes`, `modelBytes`, `runningMode`, `baseOptions`, `modelAssetBuffer`) or have out-of-range/non-boolean values. |
| `MP_ENGINE_INIT_FAILED` | frozen | guest | MediaPipe refused to create the task (both GPU and CPU failed). |
| `MP_PERMISSION_DENIED` | frozen | guest | Tauri's own permission check rejected the command. |
| `MP_IO` | frozen | Rust | A filesystem error (including an unreadable `importModel` source file). |
| `MP_UNKNOWN` | frozen | guest | Anything that could not be classified. |

Only 6 of these 16 can originate in Rust (`MP_NOT_INITIALIZED`,
`MP_MODEL_MISSING`, `MP_MODEL_CORRUPT`, `MP_MODEL_DOWNLOAD_FAILED`,
`MP_UNKNOWN_MODEL`, `MP_IO`); the other 10 are guest-side only.

---

## 4. Permission identifiers

Source: `permissions/`. The capability prefix is `mediapipe:`.

### Permission sets

| Identifier | State | Grants |
| --- | --- | --- |
| `mediapipe:default` | frozen | `allow-init`, `allow-ensure-model`, `allow-read-model`, `allow-list-models`, `allow-remove-model`, `allow-import-model` — i.e. everything **except** network access |

### Command permissions

| Identifier | State | Effect |
| --- | --- | --- |
| `mediapipe:allow-init` | frozen | allows `init` |
| `mediapipe:deny-init` | frozen | denies `init` |
| `mediapipe:allow-ensure-model` | frozen | allows `ensure_model` |
| `mediapipe:deny-ensure-model` | frozen | denies `ensure_model` |
| `mediapipe:allow-read-model` | frozen | allows `read_model` |
| `mediapipe:deny-read-model` | frozen | denies `read_model` |
| `mediapipe:allow-list-models` | frozen | allows `list_models` |
| `mediapipe:deny-list-models` | frozen | denies `list_models` |
| `mediapipe:allow-remove-model` | frozen | allows `remove_model` |
| `mediapipe:deny-remove-model` | frozen | denies `remove_model` |
| `mediapipe:allow-import-model` | frozen | allows `import_model` (included in `mediapipe:default`) |
| `mediapipe:deny-import-model` | frozen | denies `import_model` |
| `mediapipe:allow-download-model` | frozen | allows `download_model` (autogenerated name) |
| `mediapipe:deny-download-model` | frozen | denies `download_model` (autogenerated name) |
| `mediapipe:allow-download` | frozen | allows `download_model` — the semantic alias recommended in the docs |
| `mediapipe:deny-download` | frozen | denies `download_model` — the semantic alias recommended in the docs |

`allow-download` and `allow-download-model` are two identifiers for the same
command. `mediapipe:allow-download` is the one the documentation recommends;
`mediapipe:allow-download-model` is the autogenerated name from `build.rs`.
Both are frozen, so neither is removed in 1.x.

The `permissions/autogenerated/**` files are **internal** build output
(regenerated by `build.rs` from the `COMMANDS` list); the identifiers they
contain are frozen, the files themselves are not.

---

## 5. Deliberately **not** in 1.0

These are conscious omissions. Nothing in the frozen surface above promises
them, and adding them later is allowed (they are not removals).

| Not in 1.0 | Why |
| --- | --- |
| **Training / custom model catalog** | The plugin ships five fixed, SHA256-pinned MediaPipe model bundles (`hand_landmarker`, `gesture_recognizer`, `pose_landmarker`, `face_detector`, `face_landmarker`), and `createTask()` only accepts those five `ModelName` kinds. There is no API to register a new manifest/model name, train or convert models, or point at an arbitrary model path. Compatible custom `.task` bytes can still be loaded directly with `createTask(kind, { modelBytes })`; `importModel(name, sourcePath)` only imports files matching one of the five manifest digests. |
| **Pose segmentation masks** | `pose_landmarker` runs with `outputSegmentationMasks: false` and the result mapper copies only landmarks/world landmarks; MediaPipe masks are WASM-owned resources and are not exposed in this release. |
| **AI Edge LLM inference** | No LLM / prompt / text-generation surface exists. The plugin covers hand, gesture, pose and face MediaPipe vision tasks only. MediaPipe LLM Inference is not integrated and is not part of the 1.0 contract. |
| **Non-Tauri web builds** | The plugin needs the Tauri IPC bridge (`plugin:mediapipe\|…`) and the Rust half for the model cache. In a plain web build use the official `@mediapipe/tasks-vision` package directly. |
| **Camera capture** | The plugin does **not** open a camera and does not own a video source. The caller supplies a `FrameSource` (`HTMLVideoElement`, `HTMLCanvasElement`, `OffscreenCanvas`, `ImageBitmap`, `HTMLImageElement`). Getting frames from a webcam is the app's job, including the permission prompt. |
| **Model removal across platforms / cache eviction policy** | `removeModel()` removes one cached file only. There is no cache-size limit, no LRU eviction and no "clear all" call in 1.0. |
| **Streaming from the Rust side** | Frame processing happens entirely in the WebView. The Rust half never sees a frame; there is no streaming IPC command. |

---

## 6. Compatibility rules for 1.x

* **Frozen** items keep their names, argument shapes and result shapes. New
  exports, new error codes, new optional options and new permission identifiers
  may be added in a minor release.
* Removing or re-shaping a frozen item requires a **2.0.0** release.
* `ErrorCodes` values are a wire contract: the Rust side serializes `code`
  strings that the guest side matches against this table.
* The two packages must always carry the same version string. `cargo test`
  (`tests/version_sync.rs`) enforces this offline.
* An `MP_*` code that is *not* in the table above must never be produced by a
  released version; unknown rejections are normalized to `MP_UNKNOWN`.
