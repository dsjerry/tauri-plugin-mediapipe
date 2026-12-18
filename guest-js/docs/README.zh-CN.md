# tauri-plugin-mediapipe

**为 [Tauri v2](https://v2.tauri.app) 提供 MediaPipe 视觉任务 —— 手部关键点、手势识别、姿态关键点与人脸检测/关键点，WASM 接线、模型分发、任务生命周期都已替你做完。**

[English](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/guest-js/README.md) | [简体中文](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/guest-js/docs/README.zh-CN.md)

> **状态：发布候选版（`1.0.0-rc.1`，发布在 npm 的 `next` dist-tag 下）。** 本文档对应 `main` 的 **`1.0.0-rc.1`**。npm 的 `latest` 仍指向 **`0.1.0-alpha.3`**，该版本**缺少模型管理 API**（`listModels`、`removeModel`、`downloadModel` 以及 `ensureModel` 的自愈行为）—— 请安装 `@next` 使用本文档描述的 API。已在 macOS（Apple Silicon，WKWebView，GPU delegate）端到端验证：单手 21 个关键点；示例实测（条件见 [docs/e2e-probe.md](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/docs/e2e-probe.md)）：640×480 静态帧中位约 11 ms、视频流约 55 fps。**Windows 已验证** —— `windows-latest` 上的 CI 验收探针通过（WebView2，CPU delegate，共享 runner 上约 74 ms/帧、约 14 fps）。**Linux 尚未验证** —— 无头 CI runner 里的 WebKitGTK 没有 WebGL 上下文，推理无法启动。

这个 npm 包是插件的**JS 半边**。Tauri v2 插件永远是成对发布的，所以还需要同名的 Rust crate：

```bash
cargo add tauri-plugin-mediapipe
npm  install tauri-plugin-mediapipe@next   # 1.0.0-rc.1 发布候选版 —— 本文档描述的 API

# `@alpha` 当前对应当 0.1.0-alpha.3，没有 listModels/removeModel/downloadModel：
# cargo add tauri-plugin-mediapipe --version 0.1.0-alpha.3
# npm  install tauri-plugin-mediapipe@alpha
```

Rust crate 与 npm 包必须同版本。跟 `main` 走没有可用的 `npm install git+…` 路径：仓库根目录没有 `package.json`，`guest-js/dist` 又被 gitignore —— 请本地构建 tarball（`cd guest-js && npm ci && npm run build && npm pack`）。

| 半边 | 负责什么 |
|---|---|
| Rust crate（`tauri-plugin-mediapipe`） | `tauri_plugin_mediapipe::init()`、能力权限、把 `.task` 模型下载 / SHA256 校验 / 缓存到应用数据目录 |
| 本 npm 包 | 下面的 TypeScript API、任务生命周期，以及（因为引擎跑在 WebView 里）`@mediapipe/tasks-vision` 依赖与它的 WASM 运行时 |

Rust 半边不碰任何帧数据，全部推理都在 WebView 内、在本机完成。

## 配置

### 1. Vite 配置（仅开发期）

包会按自身模块位置解析 WASM 运行时，依赖预打包会破坏这个路径：

```ts
// vite.config.ts
export default defineConfig({ optimizeDeps: { exclude: ["tauri-plugin-mediapipe"] } });
```

生产构建不需要额外配置。

### 2. 注册插件（Rust 侧）

```rust
fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_mediapipe::init())
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
```

### 3. 授予权限

```json
// src-tauri/capabilities/default.json
{
  "identifier": "default",
  "windows": ["main"],
  "permissions": ["core:default", "mediapipe:default", "mediapipe:allow-download"]
}
```

`mediapipe:default` 覆盖所有只在本地磁盘上操作的能力（init、查本地缓存模型、读取、用 `importModel` 导入随包分发的模型、**列出 / 删除**缓存模型）。`mediapipe:allow-download` 是**唯一**允许插件联网的权限，去掉它应用就完全离线。推理与视频流不需要任何权限。

### 4. 模型

模型文件不打进包里（从 229,746 B 的 `blaze_face_short_range.tflite` 到 8,373,440 B 的 `gesture_recognizer.task` 不等）。`ensureModel()` 的解析顺序：

1. **应用数据目录里的本地副本** → 直接用，完全离线可用。
2. **本仓库的 GitHub Releases** → 仅在授予 `allow-download` 时。
3. **MediaPipe 官方模型桶** → 兜底。

下载得到的字节在落盘前做 SHA256 校验：某个源的字节不匹配就跳过并尝试下一个源，所有源都失败时以 `MP_MODEL_DOWNLOAD_FAILED` 拒绝。**本地已缓存**的文件大小/SHA256 校验失败才是 `MP_MODEL_CORRUPT`（允许下载时 `ensureModel` 会删掉并重新下载）。完整模型表见[仓库中文 README](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/README.zh-CN.md#模型从哪来)。

想离线发布，把模型文件随应用分发，首次启动时用 `importModel(name, resourcePath)` 导入（只动磁盘；校验大小 + SHA256 后原子写入，无需联网或 `allow-download`）。仍然可以将模型文件复制进 `init()` 返回的 `modelsDir`（`<app_data_dir>/mediapipe/models`），文件名与 manifest 一致：`hand_landmarker.task`、`gesture_recognizer.task`、`pose_landmarker_lite.task`、`blaze_face_short_range.tflite`、`face_landmarker.task`。完整模型表（文件、大小、SHA256 与官方 URL，官方 URL 均锁定 `/float16/1/`）见[仓库中文 README](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/README.zh-CN.md#模型从哪来)。兼容的自定义 `.task` 字节可以直接传给 `createTask(kind, { modelBytes })`。

## 快速开始

### 静态图片 → 21 个关键点

```ts
import { init, ensureModel, createTask, processFrame, closeTask } from "tauri-plugin-mediapipe";

await init();                            // 全局调用一次，必须在其它调用之前
await ensureModel("hand_landmarker");    // 优先本地副本；仅在获准时才下载

const task = await createTask("hand_landmarker", { numHands: 2, delegate: "GPU" });
// GPU → CPU 自动回退，实际拿到什么看 task.delegate
// 首次创建要编译 shader（冷启动数秒，之后约 150 ms）

const bitmap = await createImageBitmap(await fetch("/hand.jpg").then((r) => r.blob()));
const result = await processFrame(task, bitmap);   // 传 Task 对象而不是 task.id，才能拿到完整类型

for (const hand of result.hands) {
  console.log(hand.handedness, hand.landmarks);    // "Left" | "Right" + 21 个归一化 {x, y, z}
}

await closeTask(task);                             // 之后再调用会以 MP_TASK_CLOSED 拒绝
```

### 视频流 → 每帧回调

```ts
import { startStream, stopStream } from "tauri-plugin-mediapipe";

const video = document.querySelector("video") as HTMLVideoElement; // 由你自己的采集管线喂帧

await startStream(task, video, (result) => {
  drawSkeleton(result.hands[0]?.landmarks ?? []);  // 每处理一帧回调一次
}, {
  onError: (e) => console.error("stream failed", e), // 某帧抛错时调用；之后流会停止
});

stopStream(task);                                  // 没有在跑的任务时返回 false
```

每个动画帧只取最新一帧处理、不排队，所以消费端再慢也不会累积延迟。`FrameSource` 为 `HTMLVideoElement | HTMLCanvasElement | OffscreenCanvas | ImageBitmap | HTMLImageElement | ImageData | VideoFrame`。任务在流式处理期间，对同一任务调 `processFrame(task, …)` 或重复 `startStream(task, …)` 会以 `MP_STREAM_RUNNING` 拒绝。

### 运行时更新、流控制与异步迭代

```ts
import {
  updateTask, pauseStream, resumeStream, streamStats, setStreamSource, streamFrames,
} from "tauri-plugin-mediapipe";

// 运行时更新阈值 / 数量，不重载模型，也不切换 IMAGE/VIDEO 模式。
await updateTask(task, { numHands: 1, minHandDetectionConfidence: 0.7 });

// 暂停 / 恢复正在跑的流；保持 VIDEO 模式与单调时间戳。
pauseStream(task);                      // 没有流或已暂停时返回 false
resumeStream(task);                     // 没有流或未暂停时返回 false
console.log(streamStats(task));         // { frames, skippedFrames, fps, avgProcessingMs, lastProcessingMs, lastResultAt, paused, lastError }
setStreamSource(task, anotherVideo);    // 热切换源：重置视频去重状态，时间戳保持单调

// 异步迭代处理结果；与 startStream 共享同一任务只能开一个流的互斥。
for await (const { result, frameIndex, timestampMs, processingMs } of streamFrames(task, video, {
  maxFps: 24,
  latestOnly: true,                     // 默认：消费者慢时只保留最新未读结果
  // signal: abortSignal,
})) {
  if (frameIndex > 100) break;          // break/return() 会停止流并清理
  drawSkeleton(result.hands[0]?.landmarks ?? []);
}
```

`updateTask` 接收 `UpdateTaskOptions` —— `CreateTaskOptions` 中可热更新的子集（数量、阈值、人脸关键点输出开关）。它不会重载模型（不发送 `baseOptions`/`modelAssetBuffer`），也不会切换运行模式；非对象/`null` 选项、仅创建期字段（`delegate`、`warmup`、`cacheModelBytes`、`modelBytes`）或越界值都会以 `MP_INVALID_ARGUMENT` 拒绝，已关闭任务以 `MP_TASK_CLOSED` 拒绝。

`streamStats` 返回运行中流的计数器，或该任务 id 上一次停止/失败流的最终快照（按 id 有界的缓存，下次该 id 启动新流或 `dispose()` 时清除）；从未开过流时返回 `null`。`streamFrames` 在首次 `next()` 时启动；`break`/`return()`、`signal` abort、`stopStream(task)` 和任务关闭都会正常结束迭代，而帧/任务错误会以对应的 `MediaPipeError` 拒绝 `next()` 并清理。启动前已 abort 的 signal 会直接得到已结束的迭代器。`latestOnly: true`（默认）时丢弃未读中间结果并计入 `skippedFrames`；`latestOnly: false` 时按顺序缓冲最多 64 帧，超出丢弃最旧帧（同样计入）。任务已在流式处理时调用 `streamFrames`（或反向调用 `startStream`）会以 `MP_STREAM_RUNNING` 拒绝。

### 手势 → “Open_Palm”、“Victory”、“Thumb_Up” …

```ts
const gesture = await createTask("gesture_recognizer", { numHands: 1 });
const result = await processFrame(gesture, bitmap);

console.log(result.gestures[0]?.categoryName, result.gestures[0]?.score); // "Open_Palm" 0.65
```

可以同时存在多个任务（手部 + 手势，或同种两个）；`dispose()` 会在退出时全部关闭。

### 姿态关键点 → 每个姿态 33 个点

```ts
await ensureModel("pose_landmarker");
const pose = await createTask("pose_landmarker", {
  numPoses: 1,                       // 1–8，默认 1
  minPoseDetectionConfidence: 0.5,   // 可选，0–1 阈值
  minPosePresenceConfidence: 0.5,
  minTrackingConfidence: 0.5,
});
const poseResult = await processFrame(pose, bitmap);
for (const p of poseResult.poses) {
  console.log(p.landmarks.length, p.landmarks[0]?.visibility); // 33 个点；visibility/presence 存在时保留
  console.log(p.worldLandmarks.length);                        // 33 个世界坐标关键点
}
```

使用官方 `pose_landmarker_lite` 模型；本次不暴露姿态分割 mask（`outputSegmentationMasks` 固定为 `false`）。

### 人脸检测 → 检测框 + 类别 + 关键点

```ts
await ensureModel("face_detector");
const detector = await createTask("face_detector", {
  minFaceDetectionConfidence: 0.5,   // 映射到 MediaPipe minDetectionConfidence
  minFaceSuppressionThreshold: 0.3,  // 映射到 MediaPipe minSuppressionThreshold
});
const detectionResult = await processFrame(detector, bitmap);
for (const d of detectionResult.detections) {
  console.log(d.boundingBox);       // { originX, originY, width, height, angle? }
  console.log(d.categories[0]);     // { index, categoryName, displayName?, score }
  console.log(d.keypoints);         // 归一化 2D 关键点（{ x, y, z: 0 }）
}
```

### 人脸关键点 → 478 个点、blendshapes 与变换矩阵

```ts
await ensureModel("face_landmarker");
const face = await createTask("face_landmarker", {
  numFaces: 1,                                // 1–8，默认 1
  minFaceDetectionConfidence: 0.5,
  minFacePresenceConfidence: 0.5,
  minTrackingConfidence: 0.5,
  outputFaceBlendshapes: true,                // 默认 true；false 则不返回 Face.blendshapes
  outputFacialTransformationMatrixes: true,   // 默认 true；false 则不返回 Face.transformationMatrix
});
const faceResult = await processFrame(face, bitmap);
const firstFace = faceResult.faces[0];
console.log(firstFace?.landmarks.length);     // 478 个归一化关键点
console.log(firstFace?.blendshapes);          // 52 个 blendshape；关闭时为 undefined
console.log(firstFace?.transformationMatrix); // 16 个数，来自 MediaPipe Matrix.data（不转置）；关闭时为 undefined
```

五类任务共用同一套 `processFrame` / `startStream` 生命周期、GPU→CPU 回退、预热、模型字节缓存与选项校验。选项按任务类型生效，对某类任务有效但无关的选项会被忽略。

### 模型缓存 —— 查看、强制下载、删除

```ts
import { init, listModels, downloadModel, removeModel, ensureModel, importModel, createTask } from "tauri-plugin-mediapipe";

const info = await init();
console.log(info.modelsDir, info.cached);        // 缓存目录 + 已校验的模型名

const models = await listModels();               // 清单 + 缓存状态
// [{ name, file, sha256, expectedSize, cached, actualSize, path, error }, …]

await removeModel("gesture_recognizer");         // 只动磁盘
await ensureModel("gesture_recognizer");         // 获准时会重新下载

await downloadModel("hand_landmarker", {
  onProgress: ({ received, total }) => console.log(received, total),
});                                              // 强制重新下载

// 离线：导入随应用分发的模型（只动磁盘，SHA256 校验通过才写入）。
const imported = await importModel("hand_landmarker", "/app/resources/hand_landmarker.task");
console.log(imported.path, imported.size);

// 自定义 / 更大的兼容模型字节：跳过磁盘缓存与 read_model IPC。
const custom = await createTask("pose_landmarker", { modelBytes: customPoseTaskBytes });
```

`ensureModel` 在允许下载时会自动修复损坏缓存；`listModels().error` 可区分 `MP_MODEL_MISSING` 与 `MP_MODEL_CORRUPT`。

`importModel(name, sourcePath)` 会先校验源文件大小与 SHA256，再原子写入缓存，全程不触网（不需要 `allow-download`）。源文件大小/SHA256 不匹配时拒绝为 `MP_MODEL_CORRUPT`，源文件读不到时拒绝为 `MP_IO`，模型名未知时拒绝为 `MP_UNKNOWN_MODEL`。`createTask(kind, { modelBytes })` 直接接收非空 `Uint8Array`，跳过磁盘缓存与 `read_model` IPC（适合离线/自训练 `.task` 或官方更大模型）；这些字节不会写入磁盘或内存缓存，仍需提供与模型匹配的 `kind`。

## API

| 导出 | 作用 |
|---|---|
| `init(options?)` | 启动引擎并定位 WASM 运行时；失败后可重试；`dispose()` 会重置状态，可再次调用 |
| `initInfo()` | 上一次成功 `init()` 的载荷 |
| `isInitialized()` | 当前是否已完成初始化（初始化前与 `dispose()` 后为 `false`） |
| `ensureModel(name, opts?)` | 确保模型已缓存，获准时可顺带下载；损坏缓存会自愈 |
| `downloadModel(name, opts?)` | 强制下载；通过 `mediapipe://model-progress` 事件上报进度 |
| `listModels()` | 返回清单 + 每个模型的缓存状态（只读磁盘） |
| `removeModel(name)` | 删除已缓存的模型文件（只动磁盘） |
| `importModel(name, sourcePath)` | 校验大小 + SHA256 后把随应用分发的 manifest 模型文件导入缓存；只动磁盘、不触网（不匹配为 `MP_MODEL_CORRUPT`，读不到为 `MP_IO`，未知模型名为 `MP_UNKNOWN_MODEL`） |
| `createTask(kind, options?)` | 创建 `hand_landmarker` / `gesture_recognizer` / `pose_landmarker` / `face_detector` / `face_landmarker` 任务；传 `options.modelBytes` 可跳过缓存与 `read_model` IPC |
| `processFrame(task, source)` | 单帧推理，source 支持任意 `FrameSource`（`HTMLVideoElement`、`HTMLCanvasElement`、`OffscreenCanvas`、`ImageBitmap`、`HTMLImageElement`、`ImageData`、`VideoFrame`） |
| `updateTask(task, options)` | 通过 MediaPipe `setOptions(partial)` 热更新任务选项（`UpdateTaskOptions`）；不重载模型、不切换模式；先校验（`MP_INVALID_ARGUMENT`），已关闭任务为 `MP_TASK_CLOSED` |
| `startStream(task, source, cb, opts?)` | 按动画帧推理最新可用的一帧；`opts.onError(e)` 在帧抛错时触发并停止流；`opts.maxFps` 限制帧率；`opts.signal` 在 abort 时停止流 |
| `stopStream(task)` | 停止该任务的流 |
| `pauseStream(task)` | 暂停运行中的流（停掉 RAF，保持 VIDEO 模式与任务时间戳）；没有流或已暂停时返回 `false` |
| `resumeStream(task)` | 恢复已暂停的流（不会重复 `setOptions`）；没有流或未暂停时返回 `false` |
| `streamStats(task)` | 返回运行中流或该任务 id 上一次停止/失败流的 `StreamStats` 快照，否则 `null` |
| `setStreamSource(task, source)` | 热切换运行中流的帧源（重置视频时间去重，保持时间戳单调）；没有流时返回 `false` |
| `streamFrames(task, source, opts?)` | `AsyncIterableIterator<FrameResult<K>>`，与 `startStream` 共享单流互斥；选项 `maxFps`、`signal`、`latestOnly`（默认 `true`；`false` 时最多缓冲 64 帧） |
| `closeTask(task)` | 释放 WASM 图 |
| `dispose()` | 关闭所有任务、释放引擎并重置初始化状态 |

`createTask` 选项：通用 `delegate`、`warmup`（boolean，默认 `true` —— 创建时跑一帧预热，让首帧更快；跳过时 `task.warmupMs` 为 `0`）、`cacheModelBytes`（boolean，默认 `true` —— 把模型字节留在内存，后续同类任务免去 IPC 读取；设为 `false` 可省内存）、`modelBytes`（非空 `Uint8Array` —— 直接使用这些模型字节，跳过磁盘缓存与 `read_model` IPC；优先于 `cacheModelBytes`，且不会写入内存模型字节缓存）、`minTrackingConfidence`（手部/手势/姿态/人脸关键点）。手部/手势：`numHands`（1–8 的整数；hand 默认 2，gesture 默认 1）、`minHandDetectionConfidence`、`minHandPresenceConfidence`。姿态：`numPoses`（1–8，默认 1）、`minPoseDetectionConfidence`、`minPosePresenceConfidence`。人脸检测：`minFaceDetectionConfidence`（→ MediaPipe `minDetectionConfidence`）、`minFaceSuppressionThreshold`（→ `minSuppressionThreshold`）。人脸关键点：`numFaces`（1–8，默认 1）、`minFaceDetectionConfidence`、`minFacePresenceConfidence`、`outputFaceBlendshapes`（boolean，默认 `true`）、`outputFacialTransformationMatrixes`（boolean，默认 `true`）。计数超出 1–8、阈值超出 0–1、非 boolean 开关、非法 `modelBytes` 或未知 `delegate` 均以 `MP_INVALID_ARGUMENT` 拒绝。不追踪手部的任务（姿态/人脸）上 `task.numHands` 为 `0`。

`startStream(task, source, onResult, opts?)` 的 `StartStreamOptions`：`onError?: (e: unknown) => void`（某帧抛错时调用，随后流停止）、`maxFps?: number`（可选帧率上限，默认不限制）、`signal?: AbortSignal`（abort 时停止流；启动前已 abort 会以 `MP_INVALID_ARGUMENT` 拒绝）。

类型：`HandResult`、`GestureResult`、`PoseResult`、`DetectionResult`、`FaceResult`、`Landmark`、`Category`、`Blendshape`、`CreateTaskOptions`、`UpdateTaskOptions`、`StreamStats`、`StreamFramesOptions`、`FrameResult<K>`、`Task<K>`、`ModelEntry`、`ImportResult`、`InitInfo`、`MediaPipeError`、`ErrorCodes`。`ResultFor<K>` 把每个 `ModelName` 映射到对应结果类型。

## 错误码

所有拒绝都是带稳定 `MP_` 前缀 `code` 的 `MediaPipeError`，按 code 分支即可，不必解析文案。`toMediaPipeError(e)` 可以把其它异常归一化。

| 错误码 | 含义 |
|---|---|
| `MP_NOT_INITIALIZED` | 没有调用 `init()` |
| `MP_INIT_FAILED` | `init()` 连不上 Rust 侧或解析不到 WASM；可安全重试 |
| `MP_PERMISSION_DENIED` | 被 Tauri capability / 权限拒绝 |
| `MP_MODEL_MISSING` | 模型未缓存且未请求下载 |
| `MP_DOWNLOAD_NOT_ALLOWED` | 模型未缓存且缺少 `allow-download` 权限 |
| `MP_MODEL_DOWNLOAD_FAILED` | 所有来源都失败（仓库 release、官方桶），包括下载内容未通过 SHA256 校验 |
| `MP_MODEL_CORRUPT` | 本地已缓存文件大小/SHA256 校验失败，或 `importModel` 源文件大小/SHA256 与清单不匹配 —— 允许下载时 `ensureModel` 会自动重下完成自愈 |
| `MP_UNKNOWN_MODEL` | 不是 `hand_landmarker` / `gesture_recognizer` / `pose_landmarker` / `face_detector` / `face_landmarker` 之一 |
| `MP_TASK_NOT_FOUND` / `MP_TASK_CLOSED` | id 不存在 / 任务已关闭 |
| `MP_STREAM_RUNNING` | 任务正在流式处理时调用 `processFrame`，或同一任务重复开流 |
| `MP_STREAM_NOT_RUNNING` | 内部 VIDEO 模式不匹配（不是“流已暂停”） |
| `MP_INVALID_ARGUMENT` | 选项非法：`numHands` / `numPoses` / `numFaces`（1–8 的整数）、`delegate`、任意置信度阈值（0–1）、非 boolean 开关（`warmup`、`cacheModelBytes`、`outputFaceBlendshapes`、`outputFacialTransformationMatrixes`）、不是非空 `Uint8Array` 的 `modelBytes`、空或非字符串的 `importModel` `sourcePath`、非法 `startStream`/`streamFrames` 选项（`maxFps`、`latestOnly`、`signal`）、传给 `startStream` 且启动前已 abort 的 `signal`，或 `updateTask` 选项为 null/非对象、包含仅创建期字段（`delegate`、`warmup`、`cacheModelBytes`、`modelBytes`）或值非法 |
| `MP_ENGINE_INIT_FAILED` | GPU **与** CPU 两种 delegate 都启动失败 |
| `MP_IO` / `MP_UNKNOWN` | 文件系统错误 / 上面没归一化的其他错误 |

完整冻结列表见 [docs/api-stability.md §3](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/docs/api-stability.md#3-mp_-error-codes)。

## 平台支持

| 平台 | WebView | 状态 |
|---|---|---|
| macOS | WKWebView | 已验证 —— Apple Silicon，GPU delegate：640×480 单帧中位约 11 ms，视频流约 55 fps（示例实测，条件见 [docs/e2e-probe.md](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/docs/e2e-probe.md)） |
| Windows | WebView2 | CI 已验证（`windows-latest`，CPU delegate，共享 runner 上约 74 ms/帧、约 14 fps） |
| Linux | WebKitGTK | 尚未验证；无头 CI WebKitGTK 没有 WebGL 上下文。同时内置 SIMD 与 no-SIMD 两套 WASM，老 WebView 也能启动（GPU 可能回退 CPU） |

## 说明

- **只做推理。** 开摄像头是应用自己的事 —— `getUserMedia` 在 WKWebView 里不可靠；推荐在 Rust 侧用 `nokhwa` 采集，再把帧喂给 `processFrame` 或 `<canvas>`。
- **隐私。** 没有任何一帧离开本机；唯一的联网行为是可选的模型下载，`importModel` 与 `createTask({ modelBytes })` 完全离线可用。
- **WASM 运行时。** `init()` 会探测 WebAssembly SIMD，选用 `vision_wasm_internal.*` 或 `vision_wasm_nosimd_internal.*`；两套都在包里。想自己托管时传 `{ wasmBasePath }`。
- **模型。** 五个 manifest 模型均使用官方默认版本（float16；pose 为 lite 版）；本次不暴露姿态分割 mask。`importModel(name, sourcePath)` 可离线导入随应用分发的 manifest 模型文件；兼容的自定义 `.task` 字节可传给 `createTask(kind, { modelBytes })`。

完整文档、架构决策（ADR-0001：WASM in WebView）、摄像头方案与基准数据：**[github.com/dsjerry/tauri-plugin-mediapipe](https://github.com/dsjerry/tauri-plugin-mediapipe)** · [English docs](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/README.md) · [本包英文 README](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/guest-js/README.md)

## 许可

MIT © 2026 dsjerry。依赖 [MediaPipe Tasks Vision](https://github.com/google-ai-edge/mediapipe)（Apache-2.0）；`dist/wasm/` 中打包的 WASM 运行时按 Apache-2.0 再分发 —— 见 [THIRD_PARTY_NOTICES.md](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/guest-js/THIRD_PARTY_NOTICES.md)。`.task` 模型文件由 Google 按其条款分发，不随本包提供。
