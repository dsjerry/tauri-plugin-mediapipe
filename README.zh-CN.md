# tauri-plugin-mediapipe

[![Status: release candidate](https://img.shields.io/badge/status-release--candidate-orange)](./docs/releasing.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

**给 [Tauri v2](https://v2.tauri.app) 用的 MediaPipe 手部关键点 & 手势识别插件 —— WASM 接线、模型分发、任务生命周期全都替你做好。**

[English](./README.md) | [简体中文](./README.zh-CN.md)

> **当前状态：发布候选版（`1.0.0-rc.1`）。** `1.0.0-rc.1` 已发布到 [crates.io](https://crates.io/crates/tauri-plugin-mediapipe)，npm 侧发布在 **`next`** dist-tag 下；`latest` 仍指向 `0.1.0-alpha.3`。变更日志见 [CHANGELOG.md](./CHANGELOG.md)，冻结的 API 清单见 [docs/api-stability.md](./docs/api-stability.md)，发布流程见 [docs/releasing.md](./docs/releasing.md)。已端到端实现并在 macOS（Apple Silicon，WKWebView）上验证：每只手 21 个关键点、静态帧 17–20ms、视频流 65fps。**Windows 已验证** —— `windows-latest` 上的 CI 验收探针通过（WebView2，CPU delegate）：21 个关键点、手势与生命周期错误码都正确（见 [docs/e2e-probe.md](./docs/e2e-probe.md)）。**Linux 尚未验证** —— 探针能跑起来，但无头 CI runner 里的 WebKitGTK 拿不到 WebGL 上下文，推理无法启动。架构决策见 [ADR-0001](./docs/adr-0001-engine-path.md)（WebView 内跑 WASM）。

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
| 模型下载 + SHA256 校验 + 本地优先缓存；查看 / 删除缓存 | 非 Tauri 的 Web 版本（请直接用官方 `@mediapipe/tasks-vision`） |
| macOS / Windows / Linux | 摄像头采集 —— 见[摄像头](#摄像头) |

## API

### 0. 安装 —— 一个插件，两个包

和所有 Tauri v2 插件一样，它以 **同名 Rust crate + 同名 npm 包** 成对发布，两边都要装：

```bash
cargo add tauri-plugin-mediapipe                # Rust 半边：插件入口、权限、模型下载与缓存
npm  install tauri-plugin-mediapipe@alpha       # JS 半边：你直接调用的 API，外加 MediaPipe WASM 引擎

# 1.0.0-rc.1 发布候选版（发布在 `next` dist-tag 下）：
cargo add tauri-plugin-mediapipe --version 1.0.0-rc.1
npm  install tauri-plugin-mediapipe@next

# 或者跟 main 走、不用已发布的 alpha：
cargo add --git https://github.com/dsjerry/tauri-plugin-mediapipe tauri-plugin-mediapipe
npm  install git+https://github.com/dsjerry/tauri-plugin-mediapipe.git
```

**一个开发服务器注意事项（Vite）：** 本包通过自身模块的相对路径定位 WASM 运行时，依赖预打包会破坏这个路径。`tauri dev` 时在 `vite.config.ts` 加上这一行即可；生产构建无需任何配置。

```ts
export default defineConfig({ optimizeDeps: { exclude: ["tauri-plugin-mediapipe"] } });
```

### 模型从哪来

`.task` 模型文件不随任何一个包分发。`ensureModel()` 按以下顺序获取：

1. 应用数据目录里**已有的本地副本** → 直接用（完全离线）。
2. **本仓库的 GitHub Releases**（[发布页](https://github.com/dsjerry/tauri-plugin-mediapipe/releases)）—— 仅在授予了 `allow-download` 权限时。
3. **MediaPipe 官方模型桶** —— release 资源不可用时的兜底。

每个文件落盘前都会比对固定的 SHA256；不匹配则返回 `MP_MODEL_CORRUPT`，且不写入缓存。

校验结果按**进程内缓存**：只要文件状态未变（大小、修改时间、inode / 变更时间），每次运行最多只会哈希一次，因此重复调用 `ensureModel` / `createTask` 不会反复哈希 8 MB。该缓存不落盘，因此冷启动时每个已缓存模型仍会校验一次（每个 8 MB 模型约 4 ms）—— 摘要校验在每次进程启动时依旧会执行。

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
  "permissions": ["core:default", "mediapipe:default", "mediapipe:allow-download"]
}
```

`mediapipe:default` 包含所有不离开本机的操作（init、本地模型查找、读取 / 列出 / 删除缓存模型）。`allow-download` 是唯一允许联网的权限 —— 去掉它，应用就是完全离线的。任务创建、推理和流式处理都在 WebView 内完成，不需要任何权限。

### 2. 静态图 —— 从一张图片拿到 21 个关键点

```ts
import { init, ensureModel, createTask, processFrame, closeTask } from "tauri-plugin-mediapipe";

await init();                                   // 最先调用一次
await ensureModel("hand_landmarker");           // 本地有就用本地；没有且允许联网才下载

const task = await createTask("hand_landmarker", {
  numHands: 2,
  delegate: "GPU",
  minHandDetectionConfidence: 0.5,   // 可选：MediaPipe 检测阈值
  minHandPresenceConfidence: 0.5,
  minTrackingConfidence: 0.5,
});
// GPU → CPU 自动回退；task.delegate 告诉你实际用的是哪个。
// 首次创建要编译 shader（冷启动数秒，之后约 150ms）。

const bitmap = await createImageBitmap(await fetch("/hand.jpg").then((r) => r.blob()));
const result = await processFrame(task, bitmap);   // 传 Task 对象而不是 task.id，结果类型才完整

for (const hand of result.hands) {
  console.log(hand.handedness, hand.landmarks);    // "Left" | "Right"，21 个归一化 {x, y, z} 点
}

await closeTask(task);                            // 释放 WASM 计算图；再调用 → MP_TASK_CLOSED
```

### 3. 视频流 —— 每帧结果通过回调返回

```ts
import { startStream, stopStream } from "tauri-plugin-mediapipe";

const video = document.querySelector("video") as HTMLVideoElement; // 由你的采集管线喂帧

await startStream(task, video, (result) => {
  drawSkeleton(result.hands[0]?.landmarks ?? []);   // 每处理完一帧就会调用
});

stopStream(task);                                   // 没有在跑的流时返回 false
```

流式模式每个动画帧只处理最新的一帧 —— 不排队，所以消费再慢也不会累积延迟。非摄像头来源可以直接传 `<canvas>` / `ImageBitmap`。

### 4. 手势识别 —— "Open_Palm"、"Victory"、"Thumb_Up"……

```ts
import { ensureModel, createTask, processFrame } from "tauri-plugin-mediapipe";

await ensureModel("gesture_recognizer");
const gesture = await createTask("gesture_recognizer", { numHands: 1 });

const result = await processFrame(gesture, bitmap);
console.log(result.gestures[0]?.categoryName, result.gestures[0]?.score); // 例如 "Open_Palm" 0.65
```

多个任务（手部 + 手势，或同种多个）可以同时存在；退出时调用 `dispose()` 一次全部关闭。

### 5. 模型缓存 —— 查看、强制下载、删除

```ts
import { init, listModels, downloadModel, removeModel, ensureModel } from "tauri-plugin-mediapipe";

const info = await init();
console.log(info.modelsDir, info.cached);          // 缓存目录绝对路径 + 已校验的模型名

const models = await listModels();                 // 清单 + 缓存状态
// [{ name, file, sha256, expectedSize, cached, actualSize, path, error }, …]

await removeModel("gesture_recognizer");           // 只动磁盘；MP_MODEL_CORRUPT 后可用
await ensureModel("gesture_recognizer");           // 允许联网时会重新下载

await downloadModel("hand_landmarker", {
  onProgress: ({ received, total }) => console.log(received, total),
});                                                // 强制重新下载（需要 allow-download）
```

`ensureModel` 会自动修复损坏的缓存：允许下载时会先删掉坏文件再重新拉取，而不是直接失败。`listModels().error` 可以区分 `MP_MODEL_MISSING` 与 `MP_MODEL_CORRUPT`。

### 错误码

每个失败都带一个固定的 `MP_` 前缀错误码，可以直接按码分支，不用解析报错文本：

| 错误码 | 含义 |
|---|---|
| `MP_NOT_INITIALIZED` | 还没调用 `init()` |
| `MP_INIT_FAILED` | `init()` 连不上 Rust 侧或解析不到 WASM 运行时；可以重试 |
| `MP_PERMISSION_DENIED` | 被 Tauri capability / 权限拒绝 |
| `MP_MODEL_MISSING` | 本地没有模型，且没有请求下载 |
| `MP_DOWNLOAD_NOT_ALLOWED` | 本地没有模型，且缺少 `allow-download` 权限 |
| `MP_MODEL_DOWNLOAD_FAILED` | 所有来源都失败（仓库 release、官方桶） |
| `MP_MODEL_CORRUPT` | 大小或 SHA256 不匹配 —— 允许下载时 `ensureModel` 会自动重下，或手动删除 |
| `MP_UNKNOWN_MODEL` | 不是 `hand_landmarker` / `gesture_recognizer` 之一 |
| `MP_TASK_NOT_FOUND` / `MP_TASK_CLOSED` | id 不存在 / 任务已关闭 |
| `MP_STREAM_RUNNING` | 任务正在流式处理时调用 `processFrame`，或同一任务重复开流 |
| `MP_STREAM_NOT_RUNNING` | 内部 VIDEO 模式不匹配（不是“流已暂停”） |
| `MP_INVALID_ARGUMENT` | `numHands`、`delegate` 或置信度阈值超出范围 |
| `MP_ENGINE_INIT_FAILED` | GPU 和 CPU 两种 delegate 都启动失败 |
| `MP_IO` / `MP_UNKNOWN` | 文件系统错误 / 上面没归一化的其他错误 |

所有失败都是带 `.code` 的 `MediaPipeError`；`toMediaPipeError(e)` 可以把其他异常归一化成它。

## 平台说明

| 平台 | WebView | 说明 |
|---|---|---|
| macOS | WKWebView | **已验证** —— 640×480 静态帧 17–20ms，视频流 65fps，Apple Silicon |
| Windows | WebView2（Chromium） | **CI 已验证** —— 验收探针在 `windows-latest` 上通过（CPU delegate，共享 runner 上约 74ms/帧、约 14fps） |
| Linux | WebKitGTK | **尚未验证。** npm 包同时带 SIMD 与 no-SIMD 两套 WASM，不支持 WebAssembly SIMD 的 WebView 也能启动（GPU 可能回退 CPU）。CI 探针在 Xvfb 下以 CPU delegate 运行，目前失败：无头 runner 里的 WebKitGTK 没有 WebGL 上下文（`GLctx.activeTexture`），而 MediaPipe 即使在 CPU delegate 下仍会碰到它 |

平台结论背后是 [`examples/hand-demo`](./examples/hand-demo) 里的验收探针 —— 覆盖范围、自行运行方式、以及仍未验证的部分见 [docs/e2e-probe.md](./docs/e2e-probe.md)。

npm 包里同时包含 `vision_wasm_internal.*` 与 `vision_wasm_nosimd_internal.*`；`init()` 会探测 WebAssembly SIMD 并选用匹配的一版。如果你把运行时放到自己的 CDN，可以用 `{ wasmBasePath }` 指过去。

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
- `removeModel()` 只删除缓存模型文件，不碰帧数据或日志。

## 开发

```bash
cargo test                                   # Rust 半边
cd guest-js && npm install && npm test       # 构建 + 单元测试（含 wasm 复制）
cd examples/hand-demo && npm install
npm run tauri dev                            # 交互式 demo：静态图 → 视频流 → 手势
MP_PROBE=1 npm run tauri dev                 # 自动化验收，最后输出 PROBE_RESULT PASS/FAIL
MP_PROBE=1 MP_PROBE_MODELS=1 npm run tauri dev  # 额外验证删除 + 重新下载（需要联网）

node examples/hand-demo/scripts/run-probe.mjs   # 同一次验收，一行命令跑完
```

`run-probe.mjs` 也是 CI 用的入口：负责安装、构建、跑探针，并把 `PROBE_RESULT` 那一行换算成退出码（0 = PASS，1 = FAIL，2 = 跑不起来，3 = 模型/引擎不可用）。在 Linux 上它会自动套上 `xvfb-run` + `dbus-run-session`。细节见 [docs/e2e-probe.md](./docs/e2e-probe.md)。

示例通过 `path` / `file:` 直接引用仓库里的两个半边，不需要先发布。决策记录在 [`docs/`](./docs)，支撑决策的探针代码在 [`spike/`](./spike/README.md)。

## 许可证

MIT © 2026 dsjerry。依赖 [MediaPipe Tasks Vision](https://github.com/google-ai-edge/mediapipe)（Apache-2.0）。`.task` 模型文件由 Google 按其自身条款分发，不随本插件打包。
