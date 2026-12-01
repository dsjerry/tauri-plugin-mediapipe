# tauri-plugin-mediapipe

[![Status: pre-alpha](https://img.shields.io/badge/status-pre--alpha-orange)](./docs/adr-0001-engine-path.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

**给 [Tauri v2](https://v2.tauri.app) 用的 MediaPipe 手部关键点 & 手势识别插件 —— WASM 接线、模型分发、任务生命周期全都替你做好。**

[English](./README.md) | [简体中文](./README.zh-CN.md)

> **当前状态：** 技术调研已完成 —— 引擎路径在 [ADR-0001](./docs/adr-0001-engine-path.md) 中定为 WebView 内跑 WASM（Apple Silicon 实测约 9ms/帧）。下面的 API 是**计划中的契约**，尚未实现，现在还没有可 `npm install` 的东西；感兴趣可以先 star / watch。

## 为什么做这个

今天在 Tauri 应用里用 [MediaPipe](https://ai.google.dev/edge/mediapipe)，每个人都得重新解决同一批问题：

1. WebView 里的 WASM 运行时、`.task` 模型文件、资源路径、打包规则，全靠手工配置。
2. 模型单个 4–9MB。提交进仓库会把它撑大；从 CDN 拉又违背离线原则。
3. macOS 的 WKWebView 里 `getUserMedia` 不稳定，"在 JS 里直接开摄像头"不是一条能走的路。
4. 初始化 / 任务生命周期 / 结果解析这些胶水代码人人重写一遍。

这个插件把这些胶水封装好，应用侧只剩几行 TypeScript。

## 范围

| v1 做 | v1 不做 |
|---|---|
| `hand_landmarker`、`gesture_recognizer` | 训练、自定义模型转换 |
| 静态图 + 视频流两种模式 | AI Edge LLM 推理 |
| 模型下载 + SHA256 校验 + 本地优先缓存 | 非 Tauri 的 Web 版本（请直接用官方 `@mediapipe/tasks-vision`） |
| macOS / Windows / Linux | 摄像头采集 —— 见[摄像头](#摄像头) |

## 计划中的 API

### 0. 安装 —— 一个插件，两个包

和所有 Tauri v2 插件一样，它以 **同名 Rust crate + 同名 npm 包** 成对发布，两边都要装：

```bash
cargo add tauri-plugin-mediapipe        # Rust 半边：插件入口、权限、模型下载与缓存
npm  install tauri-plugin-mediapipe     # JS 半边：你直接调用的 API，外加 MediaPipe WASM 引擎
```

| 半边 | 负责什么 |
|---|---|
| Rust crate | `tauri_plugin_mediapipe::init()`、capability 权限、把 `.task` 模型下载 / SHA256 校验 / 缓存到应用数据目录 |
| npm 包 | 下面的 TypeScript API、任务生命周期；并且因为引擎跑在 WebView 里（ADR-0001），`@mediapipe/tasks-vision` 这个依赖也在这一侧 |

Rust 半边从不接触帧数据，所有推理都在 WebView 里完成。

### 模型从哪来

`.task` 模型文件不随任何一个包分发。`ensureModel()` 按以下顺序获取：

1. 应用数据目录里**已有的本地副本** → 直接用（完全离线）。
2. **本仓库的 GitHub Releases**（[发布页](https://github.com/dsjerry/tauri-plugin-mediapipe/releases)）—— 仅在授予了 `allow-download` 权限时。
3. **MediaPipe 官方模型桶** —— release 资源不可用时的兜底。

每个文件落盘前都会比对固定的 SHA256；不匹配则返回 `MP_MODEL_CORRUPT`，且不写入缓存。

| 模型 | 大小 | SHA256 |
|---|---|---|
| `hand_landmarker` | 7.8 MB | `fbc2a30080c3c557093b5ddfc334698132eb341044ccee322ccf8bcf3607cde1` |
| `gesture_recognizer` | 8.0 MB | `97952348cf6a6a4915c2ea1496b4b37ebabc50cbbf80571435643c455f2b0482` |

想做完全离线的应用，把文件预先放进数据目录（或自行打包并跳过 `ensureModel`）即可 —— 见[隐私与离线](#隐私与离线)。

### 1. 注册插件（Rust 侧）

```rust
fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_mediapipe::init())
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
```

再在 `src-tauri/capabilities/default.json` 里授权：

```json
{
  "identifier": "default",
  "windows": ["main"],
  "permissions": [
    "mediapipe:allow-init",
    "mediapipe:allow-ensure-model",
    "mediapipe:allow-download",
    "mediapipe:allow-create-task",
    "mediapipe:allow-close-task",
    "mediapipe:allow-process-frame",
    "mediapipe:allow-stream"
  ]
}
```

`allow-download` 是一条独立权限：去掉它，插件就绝不会联网。

### 2. 静态图 —— 从一张图片拿到 21 个关键点

```ts
import { init, ensureModel, createTask, processFrame, closeTask } from "tauri-plugin-mediapipe";

await init();                                   // 必须最先调用一次
await ensureModel("hand_landmarker");           // 本地有就用本地；没有且允许联网才下载

const task = await createTask("hand_landmarker", { numHands: 2, delegate: "GPU" });

const bitmap = await createImageBitmap(await fetch("/hand.jpg").then((r) => r.blob()));
const result = await processFrame(task.id, bitmap);

for (const hand of result.hands) {
  console.log(hand.handedness, hand.landmarks); // "Left" | "Right"，21 个归一化 {x, y, z} 点
}

await closeTask(task.id);                       // 释放 WASM 计算图；再调用会得到 MP_TASK_CLOSED
```

### 3. 视频流 —— 每帧结果通过回调返回

```ts
import { startStream, stopStream, type HandResult } from "tauri-plugin-mediapipe";

const video = document.querySelector("video") as HTMLVideoElement; // 由你的采集管线喂帧

await startStream(task.id, video, (result: HandResult) => {
  drawSkeleton(result.hands[0]?.landmarks ?? []);  // 每处理完一帧就会调用
});

// 之后
await stopStream(task.id);
```

流式模式最多同时保留 2 帧待处理，满了就丢最旧的，消费再慢也不会累积延迟。

### 4. 手势识别 —— "Thumb_Up"、"Victory"……

```ts
import { createTask, processFrame, type GestureResult } from "tauri-plugin-mediapipe";

await ensureModel("gesture_recognizer");
const gesture = await createTask("gesture_recognizer", { numHands: 1 });

const result = await processFrame<GestureResult>(gesture.id, bitmap);
console.log(result.gestures[0]?.categoryName, result.gestures[0]?.score); // 例如 "Thumb_Up" 0.94
```

### 错误码

每个失败都带一个固定的 `MP_` 前缀错误码，可以直接按码分支，不用解析报错文本：

| 错误码 | 含义 |
|---|---|
| `MP_NOT_INITIALIZED` | 还没调用 `init()` |
| `MP_MODEL_MISSING` | 本地没有模型，且不允许下载 / 下载失败 |
| `MP_MODEL_CORRUPT` | SHA256 不匹配 —— 删掉缓存后重新 `ensureModel` |
| `MP_TASK_CLOSED` | 任务已关闭，需要重新创建 |
| `MP_ENGINE_INIT_FAILED` | GPU delegate 不可用 —— 改用 `delegate: "CPU"` 重试 |

## 平台说明（目标）

| 平台 | WebView | 说明 |
|---|---|---|
| macOS | WKWebView | GPU delegate 实测约 9ms/帧（Apple Silicon），见 ADR |
| Windows | WebView2（Chromium） | 预期是最省事的平台，尚未实测 |
| Linux | WebKitGTK | GPU delegate 可能不可用，CPU + SIMD 路径待验证 |

## 摄像头

插件**只做推理**。开摄像头是应用的事，而在 macOS 上，最常见的 Web 写法恰恰是最不稳的那种：

| 方式 | 做法 | 注意 |
|---|---|---|
| 前端 `getUserMedia` | `navigator.mediaDevices.getUserMedia({ video: true })` → `<video>` | 最简单，但 WKWebView 里不可靠 |
| Rust 侧采集 | `nokhwa`（或同类库）→ 把帧送进插件 | macOS 上可靠；需要在 `Info.plist` 里声明 `NSCameraUsageDescription` |

Rust 侧采集示意：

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

## 隐私与离线

- 推理**全部在本地**完成，任何一帧都不会离开这台机器。
- 唯一的联网行为是可选的模型下载，由 `allow-download` 控制。去掉这条权限，应用就是完全离线的。
- 想发布完全离线的应用：自己把 `.task` 文件打包进去，让 `ensureModel` 指向它们即可；插件两种情况都会做 SHA256 校验。

## 开发

```bash
spike/wasm-probe/      # 路径 A：@mediapipe/tasks-vision 跑在 WKWebView 里   （已选中）
spike/sidecar-probe/   # 路径 B：Python sidecar                               （回退方案）
```

复现这些数字的步骤见 [`spike/README.md`](./spike/README.md)。架构决策记录在 [`docs/`](./docs)。

**路线图：** M1 契约与骨架 → M2 引擎接入（`hand_landmarker`）→ M3 流式与性能 → M4 `gesture_recognizer` 与生命周期 → M5 文档与发布。

## 许可证

MIT © 2026 dsjerry。依赖 [MediaPipe Tasks Vision](https://github.com/google-ai-edge/mediapipe)（Apache-2.0）。`.task` 模型文件由 Google 按其自身条款分发，不随本插件打包。
