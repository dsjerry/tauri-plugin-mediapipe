# tauri-plugin-mediapipe

**为 [Tauri v2](https://v2.tauri.app) 提供 MediaPipe 手部关键点与手势识别 —— WASM 接线、模型分发、任务生命周期都已替你做完。**

[English](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/guest-js/README.md) | [简体中文](https://www.npmjs.com/package/tauri-plugin-mediapipe)

> **状态：发布候选版（`1.0.0-rc.1`，发布在 npm 的 `next` dist-tag 下）。** 已在 macOS（Apple Silicon，WKWebView）端到端验证：单手 21 个关键点、单张静态帧 17–20 ms、视频流约 65 fps。**Windows 已验证** —— `windows-latest` 上的 CI 验收探针通过（WebView2，CPU delegate）。**Linux 尚未验证** —— 无头 CI runner 里的 WebKitGTK 没有 WebGL 上下文，推理无法启动。

这个 npm 包是插件的**JS 半边**。Tauri v2 插件永远是成对发布的，所以还需要同名的 Rust crate：

```bash
cargo add tauri-plugin-mediapipe
npm  install tauri-plugin-mediapipe@alpha

# 1.0.0-rc.1 发布候选版（发布在 `next` dist-tag 下）：
cargo add tauri-plugin-mediapipe --version 1.0.0-rc.1
npm  install tauri-plugin-mediapipe@next
```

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

`mediapipe:default` 覆盖所有只在本地磁盘上操作的能力（init、查本地缓存模型、读取模型）。`mediapipe:allow-download` 是**唯一**允许插件联网的权限，去掉它应用就完全离线。推理与视频流不需要任何权限。

### 4. 模型

`.task` 文件不打进包里（单个 4–9 MB）。`ensureModel()` 的解析顺序：

1. **应用数据目录里的本地副本** → 直接用，完全离线可用。
2. **本仓库的 GitHub Releases** → 仅在授予 `allow-download` 时。
3. **MediaPipe 官方模型桶** → 兜底。

每个文件写入磁盘前都做 SHA256 校验，不匹配会以 `MP_MODEL_CORRUPT` 失败且不缓存任何东西。完整模型表见[仓库 README](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/README.zh-CN.md#模型--从哪里来)。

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
});

stopStream(task);                                  // 没有在跑的任务时返回 false
```

每个动画帧只取最新一帧处理、不排队，所以消费端再慢也不会累积延迟。非摄像头来源可以传 `<canvas>` 或 `ImageBitmap` 代替 `<video>`。

### 手势 → “Open_Palm”、“Victory”、“Thumb_Up” …

```ts
const gesture = await createTask("gesture_recognizer", { numHands: 1 });
const result = await processFrame(gesture, bitmap);

console.log(result.gestures[0]?.categoryName, result.gestures[0]?.score); // "Open_Palm" 0.65
```

可以同时存在多个任务（手部 + 手势，或同种两个）；`dispose()` 会在退出时全部关闭。

### 模型缓存 —— 查看、强制下载、删除

```ts
import { init, listModels, downloadModel, removeModel, ensureModel } from "tauri-plugin-mediapipe";

const info = await init();
console.log(info.modelsDir, info.cached);        // 缓存目录 + 已校验的模型名

const models = await listModels();               // 清单 + 缓存状态
// [{ name, file, sha256, expectedSize, cached, actualSize, path, error }, …]

await removeModel("gesture_recognizer");         // 只动磁盘
await ensureModel("gesture_recognizer");         // 获准时会重新下载

await downloadModel("hand_landmarker", {
  onProgress: ({ received, total }) => console.log(received, total),
});                                              // 强制重新下载
```

`ensureModel` 在允许下载时会自动修复损坏缓存；`listModels().error` 可区分 `MP_MODEL_MISSING` 与 `MP_MODEL_CORRUPT`。

## API

| 导出 | 作用 |
|---|---|
| `init(options?)` | 启动引擎并定位 WASM 运行时；失败后可重试 |
| `ensureModel(name, opts?)` | 确保模型已缓存，获准时可顺带下载；损坏缓存会自愈 |
| `downloadModel(name, opts?)` | 强制下载；通过 `mediapipe://model-progress` 事件上报进度 |
| `listModels()` | 返回清单 + 每个模型的缓存状态（只读磁盘） |
| `removeModel(name)` | 删除已缓存的模型文件（只动磁盘） |
| `createTask(kind, options?)` | 创建 `hand_landmarker` / `gesture_recognizer` 任务 |
| `processFrame(task, source)` | 单帧推理，source 支持 `ImageBitmap` / `HTMLVideoElement` / `HTMLCanvasElement` |
| `startStream(task, source, cb)` | 按动画帧推理最新可用的一帧 |
| `stopStream(task)` | 停止该任务的流 |
| `closeTask(task)` | 释放 WASM 图 |
| `dispose()` | 关闭所有任务并释放引擎 |

`createTask` 选项：`numHands`、`delegate`、`minHandDetectionConfidence`、`minHandPresenceConfidence`、`minTrackingConfidence`、`warmup`（默认 `true`）、`cacheModelBytes`（默认 `true`）。

类型：`HandResult`、`GestureResult`、`Task<K>`、`ModelEntry`、`InitInfo`、`MediaPipeError`、`ErrorCodes`。

## 错误码

所有拒绝都是带稳定 `MP_` 前缀 `code` 的 `MediaPipeError`，按 code 分支即可，不必解析文案。`toMediaPipeError(e)` 可以把其它异常归一化。

| 错误码 | 含义 |
|---|---|
| `MP_NOT_INITIALIZED` | 没有调用 `init()` |
| `MP_INIT_FAILED` | `init()` 连不上 Rust 侧或解析不到 WASM；可安全重试 |
| `MP_PERMISSION_DENIED` | 被 Tauri capability / 权限拒绝 |
| `MP_MODEL_MISSING` | 模型未缓存且未请求下载 |
| `MP_DOWNLOAD_NOT_ALLOWED` | 模型未缓存且缺少 `allow-download` 权限 |
| `MP_MODEL_DOWNLOAD_FAILED` | 两个来源都失败 |
| `MP_MODEL_CORRUPT` | 大小或 SHA256 不匹配 —— 允许下载时 `ensureModel` 会自动重下 |
| `MP_UNKNOWN_MODEL` | 不是 `hand_landmarker` / `gesture_recognizer` |
| `MP_TASK_NOT_FOUND` / `MP_TASK_CLOSED` | id 不存在 / 任务已关闭 |
| `MP_STREAM_RUNNING` | 任务正在流式处理时调用 `processFrame`，或同一任务重复开流 |
| `MP_INVALID_ARGUMENT` | `numHands`、`delegate` 或置信度阈值超范围 |
| `MP_ENGINE_INIT_FAILED` | GPU **与** CPU 两种 delegate 都启动失败 |

## 平台支持

| 平台 | WebView | 状态 |
|---|---|---|
| macOS | WKWebView | 已验证 —— 640×480 单帧 17–20 ms，视频流 65 fps |
| Windows | WebView2 | 尚未实测 |
| Linux | WebKitGTK | 尚未实测；同时内置 SIMD 与 no-SIMD 两套 WASM，老 WebView 也能启动（GPU 可能回退 CPU） |

## 说明

- **只做推理。** 开摄像头是应用自己的事 —— `getUserMedia` 在 WKWebView 里不可靠；推荐在 Rust 侧用 `nokhwa` 采集，再把帧喂给 `processFrame` 或 `<canvas>`。
- **隐私。** 没有任何一帧离开本机；唯一的联网行为是可选的模型下载。
- **WASM 运行时。** `init()` 会探测 WebAssembly SIMD，选用 `vision_wasm_internal.*` 或 `vision_wasm_nosimd_internal.*`；两套都在包里。想自己托管时传 `{ wasmBasePath }`。

完整文档、架构决策（ADR-0001：WASM in WebView）、摄像头方案与基准数据：**[github.com/dsjerry/tauri-plugin-mediapipe](https://github.com/dsjerry/tauri-plugin-mediapipe)** · [English docs](https://github.com/dsjerry/tauri-plugin-mediapipe/blob/main/README.md)

## 许可

MIT © 2026 dsjerry。依赖 [MediaPipe Tasks Vision](https://github.com/google-ai-edge/mediapipe)（Apache-2.0）。`.task` 模型文件由 Google 按其条款分发，不随本包提供。
