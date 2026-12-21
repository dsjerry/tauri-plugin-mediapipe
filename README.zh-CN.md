# tauri-plugin-mediapipe

[![Status: release candidate](https://img.shields.io/badge/status-release--candidate-orange)](./docs/releasing.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

**给 [Tauri v2](https://v2.tauri.app) 用的 MediaPipe 视觉任务插件 —— 手部关键点、手势识别、姿态关键点与人脸检测/关键点，WASM 接线、模型分发、任务生命周期全都替你做好。**

[English](./README.md) | [简体中文](./README.zh-CN.md)

> **当前状态：发布候选版 `1.0.0-rc.2`。** 已发布到 [crates.io](https://crates.io/crates/tauri-plugin-mediapipe)，npm 的 `latest` 与 `next` 都指向 `1.0.0-rc.2`（旧版 `0.1.0-alpha.3` 已弃用）。已在 macOS 与 Windows CI 验证；Linux 尚未验证 —— Linux E2E 探针在 CI 中是实验性、非阻断 job（无头 WebKitGTK 拿不到 WebGL 上下文）—— 详见[平台支持](#平台支持)。
>
> 文档：[CHANGELOG](./CHANGELOG.md) · [API 稳定性](./docs/api-stability.md) · [发布流程](./docs/releasing.md) · [迁移指南 0.1.0-alpha.3 → 1.0](./docs/migration-0.1.0-alpha.3-to-1.0.md) · [e2e 探针](./docs/e2e-probe.md) · [ADR-0001](./docs/adr-0001-engine-path.md)

**目录：** [为什么做这个](#为什么做这个) · [范围](#范围) · [快速开始](#快速开始) · [任务与选项](#任务与选项) · [模型与离线](#模型与离线) · [流与运行时更新](#流与运行时更新) · [错误码](#错误码) · [平台支持](#平台支持) · [权限、隐私与 CSP](#权限隐私与-csp) · [摄像头](#摄像头) · [开发](#开发) · [许可证](#许可证)

## 为什么做这个

在 Tauri 应用里用 [MediaPipe](https://ai.google.dev/edge/mediapipe)，每个人都得重新解决同一批问题：

1. WebView 里的 WASM 运行时、`.task` 模型文件、资源路径和打包规则全靠手工配置。
2. 模型文件从 0.2 MB 到 8 MB 不等；提交进仓库会撑大仓库，从 CDN 拉又破坏离线使用。
3. macOS 的 WKWebView 里 `getUserMedia` 不稳定，"在 JS 里直接开摄像头"不是一条能走的路。
4. 初始化、任务生命周期、结果解析这些胶水代码人人重写一遍。

这个插件把这些胶水封装好，应用侧只剩几行 TypeScript。

## 范围

| v1 做 | v1 不做 |
|---|---|
| `hand_landmarker`、`gesture_recognizer`、`pose_landmarker`、`face_detector`、`face_landmarker` | 训练、自定义模型转换（兼容的模型字节仍可用 `createTask({ modelBytes })` 加载） |
| 静态图 + 视频流两种模式 | 姿态分割 mask（本次不暴露） |
| 模型下载 + SHA256 校验 + 本地优先缓存；查看 / 删除 / 导入缓存模型 | AI Edge LLM 推理；非 Tauri 的 Web 版本（请直接用官方 `@mediapipe/tasks-vision`） |
| macOS / Windows（Linux 为实验性，尚未验证） | 摄像头采集 —— 见[摄像头](#摄像头) |

## 快速开始

### 安装

Rust crate 与 npm 包必须装同一版本：

```bash
cargo add tauri-plugin-mediapipe --version 1.0.0-rc.2
npm install tauri-plugin-mediapipe@next
```

`npm install tauri-plugin-mediapipe@alpha` 对应 `0.1.0-alpha.3`，缺少 `listModels`、`removeModel`、`downloadModel` 以及 `ensureModel` 的自愈行为。要使用本文档描述的 API，请安装 `@next`。从 `0.1.0-alpha.3` 升级请见[迁移指南](./docs/migration-0.1.0-alpha.3-to-1.0.md)。

- **Rust crate** 负责插件入口、能力权限，以及把模型下载 / SHA256 校验 / 缓存到应用数据目录。
- **npm 包** 负责 TypeScript API、任务生命周期，以及运行在 WebView 内的 `@mediapipe/tasks-vision` 引擎。

Rust 半边不碰任何帧数据；全部推理都在 WebView 内完成。

<details>
<summary>跟 <code>main</code> 走（不使用已发布版本）</summary>

Rust 半边可以用 `cargo add --git https://github.com/dsjerry/tauri-plugin-mediapipe tauri-plugin-mediapipe`。JS 半边**不能**用 `npm install git+…`（仓库根目录没有 `package.json`，`guest-js/dist` 也被 gitignore）；请本地构建 tarball：

```bash
cd guest-js && npm ci && npm run build && npm pack   # → tauri-plugin-mediapipe-<version>.tgz
# 在你自己的应用里：npm install /path/to/tauri-plugin-mediapipe-<version>.tgz
```

</details>

**Vite 开发服务器注意事项：** 包会按自身模块位置解析 WASM 运行时，依赖预打包会破坏这个路径。`tauri dev` 时在 `vite.config.ts` 加上这一行；生产构建无需任何配置。

```ts
// vite.config.ts
export default defineConfig({ optimizeDeps: { exclude: ["tauri-plugin-mediapipe"] } });
```

### 注册插件（Rust 侧）

```rust
fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_mediapipe::init())
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
```

在 `src-tauri/capabilities/default.json` 里授权：

```json
{
  "identifier": "default",
  "windows": ["main"],
  "permissions": ["core:default", "mediapipe:default", "mediapipe:allow-download"]
}
```

`mediapipe:default` 覆盖所有只在本地磁盘上操作的能力（init、本地查找、读取、用 `importModel` 导入随包分发的模型、列出 / 删除缓存模型）。`mediapipe:allow-download` 是唯一允许插件联网的权限；去掉它应用就完全离线。任务创建、推理和流式处理都在 WebView 内完成，不需要任何权限。详见[权限、隐私与 CSP](#权限隐私与-csp)。

### 从静态图拿手部关键点

```ts
import { init, ensureModel, createTask, processFrame, closeTask } from "tauri-plugin-mediapipe";

await init();                            // 最先调用一次
await ensureModel("hand_landmarker");    // 本地有就用本地；没有且允许联网才下载

const task = await createTask("hand_landmarker", {
  numHands: 2,
  delegate: "GPU",                       // GPU → CPU 自动回退；task.delegate 告诉你实际结果
});

const bitmap = await createImageBitmap(await fetch("/hand.jpg").then((r) => r.blob()));
const result = await processFrame(task, bitmap);   // 传 Task 对象而不是 task.id，结果类型才完整

for (const hand of result.hands) {
  console.log(hand.handedness, hand.landmarks);    // "Left" | "Right" + 21 个归一化 {x, y, z}
}

await closeTask(task);                   // 释放 WASM 计算图；再调用会以 MP_TASK_CLOSED 拒绝
```

首次创建任务要编译 shader（冷启动数秒，之后约 150 ms）。`warmup: false` 会跳过预热帧（`task.warmupMs` 为 `0`）。

### 视频流

```ts
import { startStream, stopStream } from "tauri-plugin-mediapipe";

const video = document.querySelector("video") as HTMLVideoElement; // 由你的采集管线喂帧

await startStream(task, video, (result) => {
  drawSkeleton(result.hands[0]?.landmarks ?? []);   // 每处理完一帧调用一次
}, {
  onError: (e) => console.error("stream failed", e), // 某帧抛错时调用；之后流会停止
  maxFps: 30,                                       // 可选：限制每秒处理帧数（默认不限制）
  // signal: abortSignal,                             // 可选：abort 后停止流
});

stopStream(task);                                   // 没有在跑的流时返回 false
```

每个动画帧只处理最新的一帧 —— 不排队，所以消费再慢也不会累积延迟。`FrameSource` 支持 `HTMLVideoElement | HTMLCanvasElement | OffscreenCanvas | ImageBitmap | HTMLImageElement | ImageData | VideoFrame`。若 `signal` 在启动前已 abort，`startStream` 会以 `MP_INVALID_ARGUMENT` 拒绝。任务在流式处理期间，对同一任务调用 `processFrame(task, …)` 或重复 `startStream(task, …)` 都会以 `MP_STREAM_RUNNING` 拒绝 —— 需先 `stopStream`。暂停/恢复、统计与异步迭代见[流与运行时更新](#流与运行时更新)。

## 任务与选项

五个模型共用同一套 `processFrame` / `startStream` 生命周期、GPU→CPU 自动回退、预热、模型字节缓存与选项校验。`processFrame` 根据任务的 `ModelName` 返回对应类型的结果（`ResultFor<K>`）。

| `ModelName` | 输出 | 结果类型 | 默认模型 |
|---|---|---|---|
| `hand_landmarker` | 每只手 21 个关键点、世界坐标、左右手 | `HandResult` | `hand_landmarker.task` · 7.5 MiB |
| `gesture_recognizer` | 手部关键点 + 手势类别 | `GestureResult` | `gesture_recognizer.task` · 8.0 MiB |
| `pose_landmarker` | 每个姿态 33 个关键点 + 世界坐标 | `PoseResult` | `pose_landmarker_lite.task` · 5.5 MiB |
| `face_detector` | 检测框、类别与关键点 | `DetectionResult` | `blaze_face_short_range.tflite` · 224 KiB |
| `face_landmarker` | 478 个关键点、52 个 blendshape、4×4 变换矩阵 | `FaceResult` | `face_landmarker.task` · 3.6 MiB |

### 手势识别

```ts
await ensureModel("gesture_recognizer");
const gesture = await createTask("gesture_recognizer", { numHands: 1 });

const result = await processFrame(gesture, bitmap);
console.log(result.gestures[0]?.categoryName, result.gestures[0]?.score); // 例如 "Open_Palm" 0.65
```

### 姿态关键点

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
  console.log(p.landmarks.length);          // 33 个归一化 {x, y, z, visibility?, presence?}
  console.log(p.landmarks[0]?.visibility);  // MediaPipe 提供时保留
  console.log(p.worldLandmarks.length);     // 33 个世界坐标关键点
}
```

使用官方 `pose_landmarker_lite` 模型；本次不暴露姿态分割 mask（`outputSegmentationMasks` 固定为 `false`）。

### 人脸检测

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
  console.log(d.keypoints);         // 归一化关键点（{ x, y, z: 0 }）
}
```

### 人脸关键点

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
const first = faceResult.faces[0];
console.log(first?.landmarks.length);         // 478 个归一化关键点
console.log(first?.blendshapes);              // 52 个 blendshape；关闭时为 undefined
console.log(first?.transformationMatrix);     // 16 个数，来自 MediaPipe Matrix.data（不转置）
```

### 选项

`createTask(kind, options?)` 接受以下选项。对某类任务有效但与该任务无关的选项会被忽略；取值仍会校验。

| 选项 | 适用任务 | 说明 |
|---|---|---|
| `delegate` | 全部 | `"GPU"`（默认）或 `"CPU"`；GPU 失败时自动回退 CPU。 |
| `warmup` | 全部 | boolean，默认 `true`；创建时跑一帧预热，跳过时 `task.warmupMs` 为 `0`。 |
| `cacheModelBytes` | 全部 | boolean，默认 `true`；把模型字节留在内存（约 8 MB/模型），后续同类任务免去 IPC 读取。 |
| `modelBytes` | 全部 | 非空 `Uint8Array`；直接使用这些字节，跳过磁盘缓存与 `read_model` IPC；优先于 `cacheModelBytes`，不会写入内存模型缓存。 |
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

计数必须是 1–8 的整数，阈值必须是 0–1 的数值，布尔开关必须是真正的 boolean —— 非法值、未知 `delegate`、非对象 options 或非 `Uint8Array` 的 `modelBytes` 都会以 `MP_INVALID_ARGUMENT` 拒绝。不追踪手部的任务（pose / face）上 `task.numHands` 为 `0`。

多个任务（手部 + 手势，或同种多个）可以同时存在。`closeTask(task)` 释放该任务的 WASM 计算图，之后再调用会以 `MP_TASK_CLOSED` 拒绝。`dispose()` 关闭全部任务并重置引擎状态（之后再调用 `init()` 可重新开始）。`initInfo()` 返回上一次成功 `init()` 的载荷，`isInitialized()` 返回当前是否已初始化。

## 模型与离线

模型文件不随任何一个包分发，也不在 GitHub Releases 上镜像。`ensureModel()` 按以下顺序获取：

1. 应用数据目录里**已有的本地副本** → 直接用（完全离线可用）。
2. **MediaPipe 官方模型桶** —— 仅在授予 `allow-download` 权限时。

下载得到的字节在落盘前会比对固定的 SHA256；校验不匹配或下载失败返回 `MP_MODEL_DOWNLOAD_FAILED`。**本地已缓存**的文件大小或 SHA256 校验失败才是 `MP_MODEL_CORRUPT`（允许下载时 `ensureModel` 会删掉坏文件并重新下载完成自愈）。

校验结果按**进程内缓存**：状态未变的文件（大小、修改时间、inode / 变更时间）每次运行最多哈希一次，因此重复调用 `ensureModel` / `createTask` 不会反复哈希 8 MB。该缓存不落盘，冷启动时每个已缓存模型仍会校验一次（每个 8 MB 模型约 4 ms）。

Rust 侧模型下载支持标准 `HTTPS_PROXY` / `HTTP_PROXY` 环境变量，并使用系统根证书（适合企业代理或自签名 CA 场景）。下载总超时更宽容，按文件大小缩放且每个源至少有 180 s（8 MB 模型至少 180 s）。底层 ureq 2 不解析 `NO_PROXY`，因此不支持 `NO_PROXY`。如果官方模型桶慢或不可达，请配置代理，或改用 `importModel` / `createTask({ modelBytes })` 随应用分发模型（完全离线）。

| 模型 | 文件 | 大小 |
|---|---|---|
| `hand_landmarker` | `hand_landmarker.task` | 7,819,105 B（≈ 7.5 MiB） |
| `gesture_recognizer` | `gesture_recognizer.task` | 8,373,440 B（≈ 8.0 MiB） |
| `pose_landmarker` | `pose_landmarker_lite.task` | 5,777,746 B（≈ 5.5 MiB） |
| `face_detector` | `blaze_face_short_range.tflite` | 229,746 B（≈ 224 KiB） |
| `face_landmarker` | `face_landmarker.task` | 3,758,596 B（≈ 3.6 MiB） |

官方桶 URL 均锁定版本号（`/float16/1/`；`gesture_recognizer` 旧清单用的是 `/latest/`）。以上均为官方默认模型（float16；pose 为 lite 版）。

<details>
<summary>固定 SHA256 与官方 URL</summary>

| 模型 | SHA256 | 官方 URL |
|---|---|---|
| `hand_landmarker` | `fbc2a30080c3c557093b5ddfc334698132eb341044ccee322ccf8bcf3607cde1` | `https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task` |
| `gesture_recognizer` | `97952348cf6a6a4915c2ea1496b4b37ebabc50cbbf80571435643c455f2b0482` | `https://storage.googleapis.com/mediapipe-models/gesture_recognizer/gesture_recognizer/float16/1/gesture_recognizer.task` |
| `pose_landmarker` | `59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a` | `https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task` |
| `face_detector` | `b4578f35940bf5a1a655214a1cce5cab13eba73c1297cd78e1a04c2380b0152f` | `https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite` |
| `face_landmarker` | `64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff` | `https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task` |

</details>

### 离线与自定义模型

把模型文件随应用分发，首次启动时导入一次 —— `importModel` 校验大小 + SHA256 后原子写入，全程不触网，也不需要 `allow-download` 权限。任意兼容的 `.task` 字节可以直接传给 `createTask({ modelBytes })`：

```ts
import { init, importModel, ensureModel, createTask } from "tauri-plugin-mediapipe";

await init();
const imported = await importModel("hand_landmarker", "/path/to/app/resources/hand_landmarker.task");
console.log(imported.path, imported.size);

await ensureModel("hand_landmarker", { download: false }); // 此后直接走本地缓存
const custom = await createTask("pose_landmarker", { modelBytes: customPoseTaskBytes });
```

- `importModel(name, sourcePath)`：源文件大小/SHA256 与清单不匹配时拒绝为 `MP_MODEL_CORRUPT`，源文件读不到为 `MP_IO`，模型名未知为 `MP_UNKNOWN_MODEL`，`sourcePath` 为空或非字符串为 `MP_INVALID_ARGUMENT`；成功后会清除该 `name` 的内存模型字节缓存。
- `createTask(kind, { modelBytes })`：接受非空 `Uint8Array`（适合自训练 `.task` 或官方更大模型），跳过磁盘缓存与 `read_model` IPC，不落盘也不进内存缓存，仍需提供与模型匹配的 `kind`。
- 仍然可以手工把文件复制进 `init()` 返回的 `modelsDir`（`<app_data_dir>/mediapipe/models`，文件名与 manifest 一致）。

### 模型缓存

```ts
import { init, listModels, downloadModel, removeModel, ensureModel } from "tauri-plugin-mediapipe";

const info = await init();
console.log(info.modelsDir, info.cached);          // 缓存目录绝对路径 + 已校验的模型名

const models = await listModels();                 // 五个模型的清单 + 缓存状态

await removeModel("gesture_recognizer");           // 只动磁盘；MP_MODEL_CORRUPT 后可用
await ensureModel("gesture_recognizer");           // 允许联网时会重新下载

await downloadModel("hand_landmarker", {
  onProgress: ({ received, total }) => console.log(received, total),
});                                                // 强制重新下载（需要 allow-download）
```

`ensureModel` 会自动修复损坏的缓存：允许下载时会先删掉坏文件再重新拉取，而不是直接失败。`listModels().error` 可以区分 `MP_MODEL_MISSING` 与 `MP_MODEL_CORRUPT`。

## 流与运行时更新

`startStream(task, source, onResult, opts?)` 是一个只处理最新帧的 RAF 循环。除了上面示例里的 `onError`、`maxFps`、`signal`，流还可以暂停、恢复、热换源、查看统计，以及用异步迭代器消费：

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

// 异步迭代处理结果（与 startStream 共享单流互斥）。
for await (const { result, frameIndex, timestampMs, processingMs } of streamFrames(task, video, {
  maxFps: 24,
  latestOnly: true,                     // 默认；false 时按顺序最多缓冲 64 帧
  // signal: abortSignal,
})) {
  if (frameIndex > 100) break;          // break/return() 会停止流并清理
  drawSkeleton(result.hands[0]?.landmarks ?? []);
}
```

- **`updateTask(task, options)`** 接收 `UpdateTaskOptions`，即 `CreateTaskOptions` 中可热更新的子集（数量、阈值、人脸关键点输出开关）。它只调用 MediaPipe `setOptions(partial)` —— 不重载模型（不发送 `baseOptions`/`modelAssetBuffer`），也不切换 IMAGE/VIDEO 模式。选项先校验：null/非对象、仅创建期字段（`delegate`、`warmup`、`cacheModelBytes`、`modelBytes`）或越界/非 boolean 值都会以 `MP_INVALID_ARGUMENT` 拒绝；已关闭任务以 `MP_TASK_CLOSED` 拒绝。
- **`streamStats(task)`** 返回运行中的计数器，或该任务 id 上一次停止/失败流的最终快照（按 id 有界缓存，直到该 id 下次开流或 `dispose()`）；从未开过流时返回 `null`。
- **`streamFrames(task, source, opts?)`** 在首次 `next()` 时启动；`break`/`return()`、`signal` abort、`stopStream(task)` 或任务关闭都会正常结束迭代；帧/任务错误会以对应的 `MediaPipeError` 拒绝 `next()` 并清理。启动前已 abort 的 signal 直接结束且不启动。`latestOnly: true`（默认）时未读的中间结果会被丢弃并计入 `skippedFrames`；`latestOnly: false` 时按顺序最多缓冲 64 帧，超出丢弃最旧的。
- 同一任务只能有一个流：`startStream` 运行期间调用 `streamFrames`（或再次 `startStream`）会以 `MP_STREAM_RUNNING` 拒绝，反之亦然。

## 错误码

每个失败都是带稳定 `MP_*` 错误码的 `MediaPipeError` —— 直接按错误码分支，不用解析文本。`toMediaPipeError(e)` 可以把其他异常归一化。

| 错误码 | 含义 |
|---|---|
| `MP_NOT_INITIALIZED` | 还没调用 `init()`（或引擎已被 dispose）。 |
| `MP_INIT_FAILED` | `init()` 连不上 Rust 侧或解析不到 WASM 运行时；可以重试。 |
| `MP_PERMISSION_DENIED` | 被 Tauri capability / 权限拒绝。 |
| `MP_MODEL_MISSING` | 本地没有模型，且没有请求下载。 |
| `MP_DOWNLOAD_NOT_ALLOWED` | 本地没有模型，且缺少 `mediapipe:allow-download` 权限。 |
| `MP_MODEL_DOWNLOAD_FAILED` | 下载失败，或下载内容未通过 SHA256 校验。 |
| `MP_MODEL_CORRUPT` | 本地已缓存文件大小/SHA256 校验失败，或 `importModel` 源文件与清单不匹配；允许下载时 `ensureModel` 会自愈重下。 |
| `MP_UNKNOWN_MODEL` | 不是五个模型名之一。 |
| `MP_TASK_NOT_FOUND` / `MP_TASK_CLOSED` | 任务 id 不存在 / 任务已关闭。 |
| `MP_STREAM_RUNNING` | 任务正在流式处理时调用 `processFrame`，或同一任务重复开流。 |
| `MP_STREAM_NOT_RUNNING` | 内部 VIDEO 模式不匹配（不是"流已暂停"）。 |
| `MP_INVALID_ARGUMENT` | 选项或参数非法 —— 见[选项](#选项)。包括非法 `modelBytes`/`sourcePath`、非法流选项、启动前已 abort 的 `signal`，以及传给 `updateTask` 的仅创建期字段或非法值。 |
| `MP_ENGINE_INIT_FAILED` | GPU **和** CPU 两种 delegate 都启动失败。 |
| `MP_IO` / `MP_UNKNOWN` | 文件系统错误 / 上面没归一化的其他错误。 |

完整冻结列表见 [docs/api-stability.md §3](./docs/api-stability.md#3-mp_-error-codes)。

## 平台支持

| 平台 | WebView | 状态 |
|---|---|---|
| macOS | WKWebView | **已验证** —— Apple Silicon，GPU delegate：640×480 静态帧中位约 11 ms、视频流约 55 fps（示例探针）；M0 探针（VIDEO 模式、640×480、GPU/WebGL）测得中位 9 ms / 约 111 fps。测量条件见 [docs/e2e-probe.md](./docs/e2e-probe.md) 与 [ADR-0001](./docs/adr-0001-engine-path.md)。 |
| Windows | WebView2（Chromium） | **CI 已验证** —— 验收探针在 `windows-latest` 上通过（WebView2，CPU delegate，共享 runner 约 74 ms/帧、约 14 fps）。 |
| Linux | WebKitGTK | **实验性 / 尚未验证。** 探针在 Xvfb 下以 CPU delegate 运行，并作为**非阻断的实验性 CI job** 运行，目前失败：无头 WebKitGTK 没有 WebGL 上下文（`GLctx.activeTexture`），而 MediaPipe 即使在 CPU delegate 下仍会碰到它。Windows 仍是必须的 E2E 门禁。 |

npm 包同时包含 `vision_wasm_internal.*` 与 `vision_wasm_nosimd_internal.*`；`init()` 会探测 WebAssembly SIMD 并选用匹配的一版，不支持 SIMD 的 WebView 也能启动（GPU 可能回退 CPU）。把运行时放到自己的 CDN 可传 `{ wasmBasePath }`。

平台结论背后是 [`examples/hand-demo`](./examples/hand-demo) 里的验收探针 —— 覆盖范围、自行运行方式以及仍未验证的部分见 [docs/e2e-probe.md](./docs/e2e-probe.md)。

## 权限、隐私与 CSP

- **权限。** `mediapipe:default` 授予所有只在本地磁盘上操作的能力：`init`、`ensure_model`、`read_model`、`list_models`、`remove_model`、`import_model`。`mediapipe:allow-download` 是唯一的联网权限；去掉它即为完全离线。
- **隐私。** 推理完全在本机完成，任何一帧都不会离开机器。唯一的联网行为是可选的模型下载，由 `allow-download` 控制。`importModel` 与 `createTask({ modelBytes })` 完全离线可用。`removeModel()` 只删除缓存模型文件，不碰帧数据或日志。
- **CSP。** 示例的 `src-tauri/tauri.conf.json` 为了简单设置了 `"csp": null`。生产应用不应如此：MediaPipe 需要编译 WebAssembly，`script-src` 必须包含 `'wasm-unsafe-eval'`（以及 Tauri 的 IPC / asset 源）。最小可参考配置：

```json
{
  "app": {
    "security": {
      "csp": "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' asset: http://asset.localhost blob: data:; media-src 'self' blob:; connect-src 'self' ipc: http://ipc.localhost"
    }
  }
}
```

如果用 `init({ wasmBasePath })` 把 WASM 放到自己的源/CDN，请相应调整 `connect-src`；如果帧来自摄像头或 `canvas.captureStream()`，需在 `media-src` / `img-src` 里保留 `blob:`。模型下载发生在 Rust 侧，不需要在 `connect-src` 里列模型域名。

## 摄像头

插件**只做推理**。开摄像头是应用的事，而在 macOS 上，最常见的 Web 写法恰恰是最不稳的那种：

| 方式 | 做法 | 注意 |
|---|---|---|
| 前端 `getUserMedia` | `navigator.mediaDevices.getUserMedia({ video: true })` → `<video>` | 最简单，但 WKWebView 里不可靠 |
| Rust 侧采集 | `nokhwa`（或同类库）→ 把帧送进插件 | macOS 上可靠；需要在 `Info.plist` 里声明 `NSCameraUsageDescription` |

```rust
// Cargo.toml: nokhwa = { version = "0.10", features = ["input-native"] }
let mut camera = nokhwa::Camera::new(
    nokhwa::utils::CameraIndex::Index(0),
    nokhwa::utils::RequestedFormat::new(nokhwa::utils::FrameFormat::MJPEG, nokhwa::utils::Resolution::new(640, 480)),
)?;
camera.open_stream()?;
loop {
    let frame = camera.frame()?;                  // 已解码的 RGB
    app.emit("camera-frame", frame.rgb_bytes()); // 或者通过 Tauri Channel 推送
}
```

JS 侧把每一帧转成 `ImageBitmap` 调 `processFrame`，或者把帧画进 `<canvas>` 再从 canvas 起流。

## 开发

| 需求 | 版本 / 说明 |
|---|---|
| Rust | MSRV **1.92**（`Cargo.toml` 的 `rust-version`，由锁定的 `tauri` 2.13.x 要求）；建议用 stable |
| Node.js | 包声明的最低要求 **>= 18**（`engines`）；CI 与示例在 **Node 22** 上测试（npm 发布任务用 Node 24） |
| Linux 系统库 | `libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev`（无头探针另需 `xvfb xauth dbus-x11`） |
| Xcode command line tools | 仅 macOS |

`examples/hand-demo` 通过 `file:../../guest-js` 引用仓库里的 `guest-js/`，它的 `prepare` 脚本会自动在 `guest-js/` 里执行 `npm ci` + `npm run build`，所以装示例也会顺带安装并构建插件的 JS 半边。下面的命令用 POSIX shell 写法；Windows 上在 PowerShell 用 `$env:MP_PROBE="1"; npm run tauri dev`，在 `cmd.exe` 用 `set MP_PROBE=1 && npm run tauri dev`（`scripts/run-probe.mjs` 在各平台写法一致）。

```bash
cargo test                                      # Rust 半边
cd guest-js && npm install && npm test          # 构建 + 单元测试（含 wasm 复制）
cd examples/hand-demo && npm install
npm run tauri dev                               # 交互式 demo
MP_PROBE=1 npm run tauri dev                    # 自动化验收（PROBE_RESULT PASS/FAIL）
MP_PROBE=1 MP_PROBE_MODELS=1 npm run tauri dev  # 额外验证删除 + 重新下载（需要联网）

node examples/hand-demo/scripts/run-probe.mjs   # 同一次验收，一行命令跑完
```

`run-probe.mjs` 也是 CI 用的入口：负责安装、构建、跑探针，并把 `PROBE_RESULT` 那一行换算成退出码（0 = PASS，1 = FAIL，2 = 跑不起来，3 = 模型/引擎不可用）。在 Linux 上它会自动套上 `xvfb-run` + `dbus-run-session`。示例按钮、`MP_PROBE*` 变量含义以及如何当模板复用见 [examples/hand-demo/README.md](./examples/hand-demo/README.md)；探针完整细节见 [docs/e2e-probe.md](./docs/e2e-probe.md)。决策记录在 [`docs/`](./docs)，支撑决策的探针代码在 [`spike/`](./spike/README.md)。

## 许可证

MIT © 2026 dsjerry。依赖 [MediaPipe Tasks Vision](https://github.com/google-ai-edge/mediapipe)（Apache-2.0）；npm 包中打包的 WASM 运行时按 Apache-2.0 再分发 —— 见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。`.task` 模型文件由 Google 按其自身条款分发，不随本插件打包。
