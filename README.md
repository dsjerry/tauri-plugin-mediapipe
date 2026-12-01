# tauri-plugin-mediapipe

[![Status: pre-alpha](https://img.shields.io/badge/status-pre--alpha-orange)](./docs/adr-0001-engine-path.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[MediaPipe](https://ai.google.dev/edge/mediapipe) for [Tauri v2](https://v2.tauri.app) — hand landmarks & gesture recognition, with the WASM wiring, model distribution and task lifecycle done for you.

> **Status:** research phase done (engine path decided in [ADR-0001](./docs/adr-0001-engine-path.md)). The plugin API below is the planned contract and is **not yet implemented**. Nothing to `npm install` yet — watch the repo if you're interested.

[中文说明](#中文说明) | [English](#english)

---

## English

### Why

Running MediaPipe inside a Tauri app today means solving the same problems every time:

1. The WASM runtime, `.task` model files, asset paths and bundling rules in the WebView are all manual work.
2. Model files are 4–9 MB each. Committing them bloats the repo; pulling them from a CDN breaks offline use.
3. Everyone re-implements the same init / task lifecycle / result parsing glue.

This plugin packages that glue so the app side stays a few lines of TypeScript.

### Scope

- **In v1:** `hand_landmarker` and `gesture_recognizer`, static image + video stream modes, model download with SHA256 verification and offline-first caching.
- **Not in v1:** training or custom model conversion, AI Edge LLM inference, a non-Tauri web build (use the official `@mediapipe/tasks-vision` directly there).
- **Camera capture is the app's job.** The plugin does inference only — see [Camera](#camera) for the platform caveats and recommended approaches.

### Planned API

```ts
import { init, ensureModel, createTask, startStream } from "tauri-plugin-mediapipe";

await init();
await ensureModel("hand_landmarker"); // local copy first, download only if allowed

const task = await createTask("hand_landmarker", { numHands: 2, delegate: "GPU" });

// feed frames from a <video>, ImageBitmap or canvas
await startStream(task.id, videoEl, (result) => {
  for (const hand of result.hands) console.log(hand.landmarks); // 21 normalized points
});
```

Error codes use a fixed `MP_*` prefix (`MP_MODEL_MISSING`, `MP_TASK_CLOSED`, …) so they are stable across releases.

### Platform notes (target)

| Platform | WebView | Notes |
|---|---|---|
| macOS | WKWebView | GPU delegate measured at ~9 ms/frame (Apple Silicon), see ADR |
| Windows | WebView2 (Chromium) | expected to be the most forgiving; not yet measured |
| Linux | WebKitGTK | GPU delegate may be unavailable; CPU + SIMD path to be validated |

### Camera

The plugin does not open cameras. In your app, either:

- **Front-end `getUserMedia`** — simplest, but WKWebView on macOS is unreliable for this.
- **Rust-side capture (`nokhwa` or similar)** — push frames to the plugin via `ImageBitmap` / raw RGBA. More reliable on macOS; requires `NSCameraUsageDescription` in `Info.plist`.

### Privacy & offline

Inference runs entirely on-device. The only network access is the optional model download, which is guarded by its own permission (`allow-download`) so you can ship a fully offline app by bundling models yourself.

### Development

```bash
# spike probes used for the engine-path decision (not part of the shipped plugin)
spike/wasm-probe/      # Path A: @mediapipe/tasks-vision inside WKWebView
spike/sidecar-probe/   # Path B: Python sidecar, kept as the fallback
```

Architecture decisions live in [`docs/`](./docs). Roadmap: M1 contract & skeleton → M2 engine (hand_landmarker) → M3 streaming & perf → M4 gesture_recognizer & lifecycle → M5 docs & release.

### License

MIT © 2026 dsjerry. This project depends on [MediaPipe Tasks Vision](https://github.com/google-ai-edge/mediapipe), licensed under Apache-2.0; the `.task` model files are distributed by Google under their own terms and are not bundled with this plugin.

---

## 中文说明

### 为什么做这个

在 Tauri 应用里用 MediaPipe，每个人都要重新踩一遍同样的坑：

1. WebView 里 WASM 运行时、`.task` 模型、资源路径、打包规则全靠手工配置。
2. 模型单个 4–9MB，放仓库不体面，放 CDN 又违背离线原则。
3. 初始化、任务生命周期、结果解析这些胶水代码人人重写。

这个插件把这些胶水封装好，应用侧只剩几行 TypeScript。

### v1 范围

- **做：** `hand_landmarker`、`gesture_recognizer`，静态图 + 视频流两种模式，模型下载 + SHA256 校验 + 本地优先缓存。
- **不做：** 训练、自定义模型转换、AI Edge LLM 推理、非 Tauri 的 Web 版本。
- **摄像头采集归应用。** 插件只负责推理；macOS 上 WKWebView 的 `getUserMedia` 不稳定，推荐 Rust 侧采集后把帧送进来，并在 `Info.plist` 里声明 `NSCameraUsageDescription`。

### 隐私与离线

推理全部在本地完成。唯一的联网行为是可选的模型下载，且有独立权限（`allow-download`）控制，可以做成完全离线的应用。

### 当前进展

技术选型已完成，结论是 **WASM in WebView**（单帧约 9ms，Apple Silicon），详见 [ADR-0001](./docs/adr-0001-engine-path.md)。`spike/` 目录是决策时用的探针代码，不属于发布物。下一步是 M1：先定 TS/Rust 契约与仓库骨架。

### 许可证

MIT © 2026 dsjerry。依赖 MediaPipe Tasks Vision（Apache-2.0）；`.task` 模型文件由 Google 按其自身条款分发，不随本插件打包。
