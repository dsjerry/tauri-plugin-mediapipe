# tauri-plugin-mediapipe

**为 [Tauri v2](https://v2.tauri.app) 提供的 MediaPipe 视觉任务插件 —— 手部关键点、手势识别、姿态关键点与人脸检测/关键点，WASM 接线、模型分发、任务生命周期都已替你做完。**

[English](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/guest-js/README.md) | [简体中文](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/guest-js/docs/README.zh-CN.md)

> **状态：发布候选版 `1.0.0-rc.2`，发布在 npm 的 `next` dist-tag 下。** `latest` 仍是 `0.1.0-alpha.3`，缺少模型管理 API（`listModels`、`removeModel`、`downloadModel` 与 `ensureModel` 自愈）—— 请安装 `@next` 使用本文档描述的 API。已在 macOS（GPU delegate：640×480 单帧约 11 ms、视频流约 55 fps）与 Windows CI（WebView2，CPU delegate）验证；Linux 尚未验证（其 E2E 探针在 CI 中是实验性、非阻断 job，因为无头 WebKitGTK 无 WebGL 上下文）。文档：[仓库中文 README](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/README.zh-CN.md) · [API 稳定性](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/docs/api-stability.md) · [迁移指南 0.1.0-alpha.3 → 1.0](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/docs/migration-0.1.0-alpha.3-to-1.0.md) · [CHANGELOG](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/CHANGELOG.md)。

这个 npm 包是插件的 **JS 半边**。Tauri v2 插件成对发布，所以还需要同版本的 Rust crate：

```bash
cargo add tauri-plugin-mediapipe --version 1.0.0-rc.2
npm install tauri-plugin-mediapipe@next
```

`@alpha` 当前对应 `0.1.0-alpha.3`，缺少 `listModels`/`removeModel`/`downloadModel`。Rust crate 与 npm 包必须同版本。跟 `main` 走没有可用的 `npm install git+…` 路径（仓库根目录没有 `package.json`，`guest-js/dist` 被 gitignore）—— 请本地构建 tarball（`cd guest-js && npm ci && npm run build && npm pack`）。

| 半边 | 负责什么 |
|---|---|
| Rust crate（`tauri-plugin-mediapipe`） | `tauri_plugin_mediapipe::init()`、能力权限、把模型下载 / SHA256 校验 / 缓存到应用数据目录 |
| 本 npm 包 | TypeScript API、任务生命周期，以及运行在 WebView 内的 `@mediapipe/tasks-vision` 引擎与 WASM 运行时 |

Rust 半边不碰任何帧数据；全部推理在本机 WebView 内完成。

## 配置

### 1. Vite 配置（仅开发期）

包会按自身模块位置解析 WASM 运行时，依赖预打包会破坏这个路径：

```ts
// vite.config.ts
export default defineConfig({ optimizeDeps: { exclude: ["tauri-plugin-mediapipe"] } });
```

生产构建不需要额外配置。

### 2. 注册插件（Rust 侧）并授权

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

`mediapipe:default` 覆盖所有只在本地磁盘上操作的能力：init、查本地缓存模型、读取、用 `importModel` 导入随包分发的模型、列出 / 删除缓存模型。`mediapipe:allow-download` 是**唯一**允许插件联网的权限 —— 去掉它应用就完全离线。推理与视频流不需要任何权限。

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
  maxFps: 30,                                        // 可选：限制每秒处理帧数（默认不限制）
  // signal: abortSignal,                             // 可选：abort 后停止流
});

stopStream(task);                                  // 没有在跑的流时返回 false
```

每个动画帧只处理最新的一帧 —— 不排队，所以消费再慢也不会累积延迟。`FrameSource` 为 `HTMLVideoElement | HTMLCanvasElement | OffscreenCanvas | ImageBitmap | HTMLImageElement | ImageData | VideoFrame`。任务在流式处理期间，对同一任务调用 `processFrame(task, …)` 或重复 `startStream(task, …)` 都会以 `MP_STREAM_RUNNING` 拒绝。

## 任务

| `ModelName` | 输出 | 结果类型 | 默认模型 |
|---|---|---|---|
| `hand_landmarker` | 每只手 21 个关键点、世界坐标、左右手 | `HandResult` | `hand_landmarker.task` · 7.5 MiB |
| `gesture_recognizer` | 手部关键点 + 手势类别 | `GestureResult` | `gesture_recognizer.task` · 8.0 MiB |
| `pose_landmarker` | 每个姿态 33 个关键点 + 世界坐标 | `PoseResult` | `pose_landmarker_lite.task` · 5.5 MiB |
| `face_detector` | 检测框、类别与关键点 | `DetectionResult` | `blaze_face_short_range.tflite` · 224 KiB |
| `face_landmarker` | 478 个关键点、52 个 blendshape、4×4 变换矩阵 | `FaceResult` | `face_landmarker.task` · 3.6 MiB |

```ts
// 手势识别
await ensureModel("gesture_recognizer");
const gesture = await createTask("gesture_recognizer", { numHands: 1 });
const gr = await processFrame(gesture, bitmap);
console.log(gr.gestures[0]?.categoryName, gr.gestures[0]?.score); // 例如 "Open_Palm" 0.65

// 姿态关键点
await ensureModel("pose_landmarker");
const pose = await createTask("pose_landmarker", { numPoses: 1 });
const pr = await processFrame(pose, bitmap);
console.log(pr.poses[0]?.landmarks.length, pr.poses[0]?.worldLandmarks.length); // 33, 33

// 人脸检测
await ensureModel("face_detector");
const detector = await createTask("face_detector", { minFaceDetectionConfidence: 0.5 });
const dr = await processFrame(detector, bitmap);
console.log(dr.detections[0]?.boundingBox, dr.detections[0]?.keypoints);

// 人脸关键点（outputFaceBlendshapes / outputFacialTransformationMatrixes 默认 true）
await ensureModel("face_landmarker");
const face = await createTask("face_landmarker", { numFaces: 1 });
const fr = await processFrame(face, bitmap);
console.log(fr.faces[0]?.landmarks.length);        // 478
console.log(fr.faces[0]?.blendshapes);             // 52 个 blendshape
console.log(fr.faces[0]?.transformationMatrix);    // 16 个数（MediaPipe Matrix.data，不转置）
```

### 选项

`createTask(kind, options?)` —— 选项按任务类型生效；对某类任务有效但与该任务无关的选项会被忽略，取值仍会校验。

| 选项 | 适用任务 | 说明 |
|---|---|---|
| `delegate` | 全部 | `"GPU"`（默认）或 `"CPU"`；GPU 失败时自动回退 CPU。 |
| `warmup` | 全部 | boolean，默认 `true`；创建时跑一帧预热（跳过时 `task.warmupMs` 为 `0`）。 |
| `cacheModelBytes` | 全部 | boolean，默认 `true`；把模型字节留在内存（约 8 MB/模型），后续同类任务免去 IPC 读取。 |
| `modelBytes` | 全部 | 非空 `Uint8Array`；直接使用这些字节，跳过磁盘缓存与 `read_model` IPC；优先于 `cacheModelBytes`，不会写入缓存。 |
| `minTrackingConfidence` | hand、gesture、pose、face landmarker | 数值 0–1。 |
| `numHands` | hand、gesture | 1–8 的整数；hand 默认 2，gesture 默认 1。 |
| `minHandDetectionConfidence`、`minHandPresenceConfidence` | hand、gesture | 数值 0–1。 |
| `numPoses` | pose | 1–8 的整数，默认 1。 |
| `minPoseDetectionConfidence`、`minPosePresenceConfidence` | pose | 数值 0–1。 |
| `minFaceDetectionConfidence` | face detector、face landmarker | 数值 0–1；对 `face_detector` 映射到 MediaPipe `minDetectionConfidence`。 |
| `minFaceSuppressionThreshold` | face detector | 数值 0–1；映射到 MediaPipe `minSuppressionThreshold`。 |
| `numFaces` | face landmarker | 1–8 的整数，默认 1。 |
| `minFacePresenceConfidence` | face landmarker | 数值 0–1。 |
| `outputFaceBlendshapes` | face landmarker | boolean，默认 `true`。 |
| `outputFacialTransformationMatrixes` | face landmarker | boolean，默认 `true`。 |

计数超出 1–8、阈值超出 0–1、非 boolean 开关、非法 `modelBytes`、非对象 options 或未知 `delegate` 都会以 `MP_INVALID_ARGUMENT` 拒绝。不追踪手部的任务（pose/face）上 `task.numHands` 为 `0`。

### 运行时更新与流控制

```ts
import {
  updateTask, pauseStream, resumeStream, streamStats, setStreamSource, streamFrames,
} from "tauri-plugin-mediapipe";

// 运行时更新阈值 / 数量：不重载模型，也不切换 IMAGE/VIDEO 模式。
await updateTask(task, { numHands: 1, minHandDetectionConfidence: 0.7 });

pauseStream(task);                      // 停掉 RAF，保持 VIDEO 模式与任务时间戳；没有流或已暂停返回 false
resumeStream(task);                     // 没有流或未暂停返回 false
console.log(streamStats(task));         // { frames, skippedFrames, fps, avgProcessingMs, lastProcessingMs, lastResultAt, paused, lastError }
setStreamSource(task, anotherVideo);    // 热切换源：重置视频去重，时间戳保持单调

for await (const { result, frameIndex, timestampMs, processingMs } of streamFrames(task, video, {
  maxFps: 24,
  latestOnly: true,                     // 默认；false 时按顺序最多缓冲 64 帧
  // signal: abortSignal,
})) {
  if (frameIndex > 100) break;          // break/return() 会停止流并清理
  drawSkeleton(result.hands[0]?.landmarks ?? []);
}
```

`updateTask` 接收 `UpdateTaskOptions`（`CreateTaskOptions` 中可热更新的子集：数量、阈值、人脸关键点输出开关）。它只调用 MediaPipe `setOptions(partial)` —— 不重载模型、不切换模式；仅创建期字段（`delegate`、`warmup`、`cacheModelBytes`、`modelBytes`）或非法值以 `MP_INVALID_ARGUMENT` 拒绝，已关闭任务以 `MP_TASK_CLOSED` 拒绝。

`streamFrames` 在首次 `next()` 时启动；`break`/`return()`、`signal` abort、`stopStream(task)` 或任务关闭都会正常结束迭代，而帧/任务错误会以对应的 `MediaPipeError` 拒绝 `next()` 并清理。启动前已 abort 的 signal 直接返回已结束的迭代器。`latestOnly: true` 丢弃未读的中间结果（计入 `skippedFrames`）；`latestOnly: false` 按顺序最多缓冲 64 帧，超出丢弃最旧的。`streamFrames` 与 `startStream` 共享单流互斥（`MP_STREAM_RUNNING`）。

## API 参考

### 生命周期与任务

| 导出 | 作用 |
|---|---|
| `init(options?)` | 启动引擎并定位 WASM 运行时；失败后可重试；`dispose()` 重置状态后可再次调用 |
| `initInfo()` | 上一次成功 `init()` 的载荷 |
| `isInitialized()` | 当前是否已完成初始化（初始化前与 `dispose()` 后为 `false`） |
| `createTask(kind, options?)` | 为任意 `ModelName` 创建任务；`options.modelBytes` 跳过缓存与 `read_model` IPC |
| `processFrame(task, source)` | IMAGE 模式单帧推理，返回 `ResultFor<K>` |
| `updateTask(task, options)` | 通过 MediaPipe `setOptions(partial)` 热更新任务选项；不重载、不切模式 |
| `closeTask(task)` | 释放该任务的 WASM 图；之后再调用以 `MP_TASK_CLOSED` 拒绝 |
| `dispose()` | 关闭所有任务、释放引擎并重置初始化状态 |

### 模型

| 导出 | 作用 |
|---|---|
| `ensureModel(name, opts?)` | 确保模型已缓存，获准时可下载；损坏缓存会自愈 |
| `downloadModel(name, opts?)` | 强制下载；通过 `mediapipe://model-progress` 事件上报进度 |
| `listModels()` | 返回清单 + 每个模型的缓存状态（只读磁盘） |
| `removeModel(name)` | 删除已缓存的模型文件（只动磁盘） |
| `importModel(name, sourcePath)` | 校验大小 + SHA256 后把随应用分发的 manifest 模型文件导入缓存；只动磁盘、不触网 |

### 流

| 导出 | 作用 |
|---|---|
| `startStream(task, source, cb, opts?)` | 按动画帧推理最新可用的一帧；选项 `onError`、`maxFps`、`signal` |
| `stopStream(task)` | 停止该任务的流（没有流时返回 `false`） |
| `pauseStream(task)` | 暂停运行中的流（停掉 RAF，保持 VIDEO 模式与时间戳）；没有流或已暂停返回 `false` |
| `resumeStream(task)` | 恢复已暂停的流（不重复 `setOptions`）；没有流或未暂停返回 `false` |
| `streamStats(task)` | 运行中或该任务上一次停止/失败流的 `StreamStats` 快照，否则 `null` |
| `setStreamSource(task, source)` | 热切换运行中流的帧源；没有流返回 `false` |
| `streamFrames(task, source, opts?)` | `AsyncIterableIterator<FrameResult<K>>`，选项 `maxFps`、`signal`、`latestOnly` |

### 值与类型

- 运行期导出：`ErrorCodes`、`MediaPipeError`、`toMediaPipeError`。
- `ErrorCodes` 映射稳定的 `MP_*` 字符串；所有拒绝都是带 `.code` 与可选 `cause` 的 `MediaPipeError`；`toMediaPipeError(e)` 可以把其他异常归一化。
- `StartStreamOptions`：`{ onError?: (e: unknown) => void; maxFps?: number; signal?: AbortSignal }`（启动前已 abort 的 `signal` 会以 `MP_INVALID_ARGUMENT` 拒绝 `startStream`）。
- `StreamFramesOptions`：`{ maxFps?: number; signal?: AbortSignal; latestOnly?: boolean }`。
- 类型：`ModelName`、`ResultFor<K>`、`HandResult`、`GestureResult`、`PoseResult`、`DetectionResult`、`FaceResult`、`Landmark`、`Category`、`Blendshape`、`CreateTaskOptions`、`UpdateTaskOptions`、`Task<K>`、`StreamStats`、`FrameResult<K>`、`ModelEntry`、`ImportResult`、`InitInfo`、`MediaPipeError`、`ErrorCodes`、`ErrorCode`。

## 模型与离线

模型文件不打进包里（每个 0.2–8 MB）。`ensureModel()` 的解析顺序：应用数据目录里的**本地副本** → **本仓库 GitHub Releases**（仅在授予 `allow-download` 时）→ **MediaPipe 官方模型桶**。下载字节在落盘前做 SHA256 校验；某个源不匹配就跳过，所有源都失败时以 `MP_MODEL_DOWNLOAD_FAILED` 拒绝。本地已缓存文件校验失败才是 `MP_MODEL_CORRUPT`（允许下载时 `ensureModel` 会删掉并重新下载）。Rust 侧下载支持 `HTTPS_PROXY` / `HTTP_PROXY` 与系统根证书（企业代理 / 自签名 CA 场景），下载总超时按文件大小缩放且每个源至少 180 s（8 MB 模型至少 180 s）；底层 ureq 2 不解析 `NO_PROXY`。完整模型表（含 SHA256 与 URL）见[仓库中文 README](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/README.zh-CN.md#模型与离线)。

```ts
import { init, importModel, ensureModel, createTask, listModels, removeModel } from "tauri-plugin-mediapipe";

await init();

// 离线：导入随应用分发的模型（只动磁盘、校验 SHA256，不需要 allow-download）。
const imported = await importModel("hand_landmarker", "/app/resources/hand_landmarker.task");
console.log(imported.path, imported.size);       // ImportResult

// 自定义 / 更大的兼容模型字节：跳过磁盘缓存与 read_model IPC。
const custom = await createTask("pose_landmarker", { modelBytes: customPoseTaskBytes });

const models = await listModels();               // [{ name, file, sha256, expectedSize, cached, actualSize, path, error }, …]
await removeModel("gesture_recognizer");         // 只动磁盘
```

`importModel` 在源文件大小/SHA256 不匹配时拒绝为 `MP_MODEL_CORRUPT`，源文件读不到为 `MP_IO`，模型名未知为 `MP_UNKNOWN_MODEL`，`sourcePath` 为空或非字符串为 `MP_INVALID_ARGUMENT`。仍然可以手工把文件复制进 `init()` 返回的 `modelsDir`（manifest 文件名：`hand_landmarker.task`、`gesture_recognizer.task`、`pose_landmarker_lite.task`、`blaze_face_short_range.tflite`、`face_landmarker.task`）。

## 错误码

| 错误码 | 含义 |
|---|---|
| `MP_NOT_INITIALIZED` | 没有调用 `init()`（或引擎已被 dispose） |
| `MP_INIT_FAILED` | `init()` 连不上 Rust 侧或解析不到 WASM 运行时；可安全重试 |
| `MP_PERMISSION_DENIED` | 被 Tauri capability / 权限拒绝 |
| `MP_MODEL_MISSING` | 模型未缓存且未请求下载 |
| `MP_DOWNLOAD_NOT_ALLOWED` | 模型未缓存且缺少 `allow-download` 权限 |
| `MP_MODEL_DOWNLOAD_FAILED` | 所有来源都失败，包括下载内容未通过 SHA256 校验 |
| `MP_MODEL_CORRUPT` | 本地已缓存文件或 `importModel` 源文件大小/SHA256 校验失败 |
| `MP_UNKNOWN_MODEL` | 不是五个模型名之一 |
| `MP_TASK_NOT_FOUND` / `MP_TASK_CLOSED` | id 不存在 / 任务已关闭 |
| `MP_STREAM_RUNNING` | 任务正在流式处理时调用 `processFrame`，或同一任务重复开流 |
| `MP_STREAM_NOT_RUNNING` | 内部 VIDEO 模式不匹配（不是"流已暂停"） |
| `MP_INVALID_ARGUMENT` | 选项/参数非法 —— 见[选项](#选项)；包括非法 `modelBytes`/`sourcePath`、非法流选项、已 abort 的 `signal` 与非法 `updateTask` 选项 |
| `MP_ENGINE_INIT_FAILED` | GPU **与** CPU 两种 delegate 都启动失败 |
| `MP_IO` / `MP_UNKNOWN` | 文件系统错误 / 上面没归一化的其他错误 |

完整冻结列表：[docs/api-stability.md §3](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/docs/api-stability.md#3-mp_-error-codes)。

## 平台支持

| 平台 | WebView | 状态 |
|---|---|---|
| macOS | WKWebView | 已验证 —— Apple Silicon，GPU delegate：640×480 单帧中位约 11 ms、视频流约 55 fps |
| Windows | WebView2 | CI 已验证（`windows-latest`，CPU delegate，共享 runner 约 74 ms/帧、约 14 fps） |
| Linux | WebKitGTK | 实验性 / 尚未验证；Linux E2E 探针为非阻断实验 job，因为无头 CI WebKitGTK 没有 WebGL 上下文（Windows 仍是必须的 E2E 门禁）。同时内置 SIMD 与 no-SIMD 两套 WASM，老 WebView 也能启动（GPU 可能回退 CPU） |

## 说明

- **只做推理。** 开摄像头是应用自己的事 —— `getUserMedia` 在 WKWebView 里不可靠；推荐在 Rust 侧用 `nokhwa` 采集，再把帧喂给 `processFrame` 或 `<canvas>`。
- **隐私。** 没有任何一帧离开本机；唯一的联网行为是可选的模型下载，`importModel` 与 `createTask({ modelBytes })` 完全离线可用。
- **WASM 运行时。** `init()` 探测 WebAssembly SIMD，选用 `vision_wasm_internal.*` 或 `vision_wasm_nosimd_internal.*`；两套都在包里。想自己托管时传 `{ wasmBasePath }`。
- **姿态 mask。** 本次不暴露（`outputSegmentationMasks` 固定为 `false`）；五个模型均使用官方默认版本（float16；pose 为 lite 版）。

完整文档、架构决策（ADR-0001：WASM in WebView）、摄像头方案与基准数据：**[github.com/dsjerry/tauri-plugin-mediapipe](https://github.com/dsjerry/tauri-plugin-mediapipe)** · [English README](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/README.md) · [本包英文 README](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/guest-js/README.md) · [迁移指南](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/docs/migration-0.1.0-alpha.3-to-1.0.md)

## 许可

MIT © 2026 dsjerry。依赖 [MediaPipe Tasks Vision](https://github.com/google-ai-edge/mediapipe)（Apache-2.0）；`dist/wasm/` 中打包的 WASM 运行时按 Apache-2.0 再分发 —— 见 [THIRD_PARTY_NOTICES.md](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/guest-js/THIRD_PARTY_NOTICES.md)。`.task` 模型文件由 Google 按其条款分发，不随本包提供。
