# ADR-0001：MediaPipe 引擎接入路径选型

- 状态：已采纳（2026-12-01）
- 决策人：项目所有者
- 阶段：M0 技术选型决策门（内部计划文档第 3 节，该计划文档未随仓库发布）
- 实测机器：Mac Mini（Apple M6，arm64），macOS 27.2.1；Node 22.23.2；tauri crate 2.13.0 / @tauri-apps/api 2.13.0；Vite 6.3.5；@mediapipe/tasks-vision 0.10.22-rc.20250304；Python 3.12.16 + mediapipe 1.2.3

## 1. 背景

项目要在 Tauri 2 应用里提供 MediaPipe Tasks Vision（v1：`hand_landmarker` + `gesture_recognizer`）能力。MediaPipe 官方没有 Rust SDK，也没有桌面预编译的 Tasks 动态库，因此需要在前端 WASM、Python sidecar、原生 FFI 三条路径里选一条作为插件的主引擎。

决策门规则（来自计划）：

- A（WASM in WebView）：三平台 30fps、单帧 <25ms → 选 A
- B（Python sidecar）：A 不达标且 B 达标 → 选 B；B 目标体积 <120MB、冷启动 <3s
- C（原生 FFI）：仅在已有现成二进制时考虑

## 2. 三路径实测结论

| 路径 | 结论 | 关键数据 |
|---|---|---|
| **A · WASM in WKWebView** | **达标，选中** | 模型加载 59ms（热）/85ms（冷）；单帧中位 **9ms**、p95 9ms，≈111fps（测量条件：Mac Mini Apple M6 / macOS 27.2.1 / WKWebView，合成 640×480 帧，GPU/WebGL delegate，VIDEO 模式，跑 40 帧取后 30 帧统计，见第 8 节）；首帧 142ms（热） |
| B · Python sidecar | 达标，作为备选保留 | onedir 226MB、冷启动 0.28s（首次 4.3s）；onefile 82MB、冷启动 2.8–4.0s；端到端中位 ~8ms、p95 ~9ms，120+fps |
| C · 原生 FFI | 不可行 | Google 不提供桌面预编译 Tasks 库或官方 C API，只能 Bazel + OpenCV/FFmpeg 源码构建；仅存在第三方 .NET 绑定与非官方 C 封装 |

A 路径的运行时体积：`vision_wasm_internal.{js,wasm}` 约 9.8MB（nosimd 版另 9.6MB；M0 时以为“可按需取舍”，现状是两套都随 npm 包分发，见文末「现状更新」）；`hand_landmarker.task` 7,819,105 B（≈7.5 MiB）、`gesture_recognizer.task` 8,373,440 B（≈8.0 MiB），模型按计划不进 npm 包，首次使用时下载并缓存。

## 3. 决策

**选 A：在 Tauri WebView 内直接运行 `@mediapipe/tasks-vision` WASM，作为插件的唯一主引擎。** Rust 侧不参与逐帧推理，只负责模型下载/缓存/校验、权限与平台配置等周边能力。

B 路径的数据与可运行探针保留在 `spike/sidecar-probe/`，作为以下情形的回退方案，不进入 v1 代码：WebKitGTK（Linux）上 GPU delegate 不可用且 CPU SIMD 性能不达标；或未来需要 WASM 不支持的任务类型。

## 4. 依据

1. 性能：A 单帧 9ms 与 B 的 8ms 处于同一量级，但 A 没有跨进程 IPC、序列化与 base64 开销，延迟更稳定，也没有 sidecar 的冷启动问题。
2. 体积与分发：A 不需要随包发布 Python 运行时（B 为 82–226MB），WASM 作为前端静态资源分发，模型按需下载。
3. 工程复杂度：A 不需要 PyInstaller 打包、sidecar 生命周期管理、stdin/stdout 协议与跨平台二进制产物；升级 MediaPipe 只需改 npm 版本。
4. 架构契合：v1 契约里的 `processFrame` / `startStream` 本来就在前端调用，A 让整条链路留在同一上下文，`VideoElement` / `ImageBitmap` 可直接送入，省去像素拷贝。

## 5. 后果与对后续里程碑的影响

- **契约调整（M1 必须吸收）**：帧输入优先使用 `HTMLVideoElement | ImageBitmap | HTMLCanvasElement | OffscreenCanvas`，直接传给 `detectForVideo` / `detect`；原计划的 RGB888 字节帧接口降级为可选兼容路径（仅供测试与非相机来源）。
- **`delegate` 作为运行时配置**：默认 `GPU`，暴露 `CPU` 选项；在 GPU 初始化失败时自动回退 CPU + SIMD。
- **首帧预热**：GPU delegate 首次运行需编译 shader，实测冷首帧 7.2s（热 142ms）。`createTask` 之后需提供 `warmup()` 或在内部用一张 1×1/合成帧预热，并把这 7s 从首帧延迟里挪到初始化阶段，UI 要有可见的进度态。
- **WASM 资源位置**：`FilesetResolver.forVisionTasks()` 需要一个可访问的目录，生产包需把 4 个 wasm 文件放进 `frontendDist` 或通过 Tauri asset 协议提供；`devUrl` 与 Vite 监听地址必须一致（见第 7 节）。
- **模型分发**：模型 SHA256 已固定（hand `fbc2a300…07cde1`，gesture `97952348…0482`），Rust 侧下载到应用数据目录并校验，前端通过 `convertFileSrc` 或 asset 协议加载。

## 6. 风险与未验证项

| 风险 | 等级 | 应对 |
|---|---|---|
| Windows（WebView2/Chromium）未实测 | 低 | Chromium 对 WASM/WebGL 支持最成熟，M2 接入时跑同一探针补数据 |
| Linux（WebKitGTK）GPU delegate 可能不可用 | **中** | M2 用 CPU + SIMD wasm 复测；不达标则启用 B 回退 |
| `@mediapipe/tasks-vision` 仍为 rc 版本 | 低 | 锁定精确版本；升级时跑探针回归 |
| 首帧 shader 编译时间长 | 中 | 见第 5 节预热策略 |

## 7. 探针过程中踩到的坑（供 M2 复用）

1. **Tauri npm 包与 Rust crate 版本必须同 minor**：`@tauri-apps/api` 2.9.0 vs `tauri` 2.13.0 时 `cargo tauri dev` 打印 `Found version mismatched Tauri packages` 后直接退出，并把 Vite 一起带走，表现为"页面什么都不输出"。
2. **`devUrl` 用 `localhost` 而 Vite 只监听 `127.0.0.1`**：WKWebView 会解析成 IPv6 而连不上，页面空白。两者统一写成 `127.0.0.1`。
3. **`@mediapipe/tasks-vision` 只有命名导出**：`import FilesetResolver from …` 在 JSC 里的报错是 `Importing binding name 'default' cannot be resolved by star export entries`，容易误判成 WebKit 兼容问题；必须用 `import { FilesetResolver, HandLandmarker } from …`。
4. **无桌面控制工具时的页面诊断法**：在 `vite.config.ts` 加中间件，记录所有 `REQ:` 并接收 `POST /__report`；页面侧每一步 `log()` 都 fire-and-forget POST，再在 `index.html` 里用 `window.addEventListener('error'/'unhandledrejection', …, true)` 捕获模块级错误。`cargo tauri dev` 会把 Vite 的 stdout 转发出来，日志文件里直接可读。
5. **Vite 改配置会自动重启**：若此时 `cargo tauri dev` 已因其他错误退出，重启会失败且不留明显痕迹；改完配置要确认 Vite 进程仍在。

## 8. 复现方式

- A 路径：`spike/wasm-probe/`，`cargo tauri dev`，看 `probe-run.log` 里的 `REPORT:` 行；合成 640×480 帧 40 次，取后 30 帧统计。
- B 路径：`spike/sidecar-probe/build.sh` + `bench.py`；matplotlib 空壳修复的根因分析见 `isolate.sh` 与 `probes/`。
- C 路径：官方安装文档（需 Bazel 源码构建），无桌面预编译产物。

## 9. 现状更新（2026-12，1.0.0）

> 以上第 1–8 节保留 M0 决策时的原文与结论，本节记录落地后的实现现状与差异。

- **WASM 构建（nosimd）**：第 2 节的“nosimd 版另 9.6MB，可按需取舍”是 M0 的设想。现状：`guest-js/scripts/copy-wasm.mjs` 会把 `vision_wasm_internal.{js,wasm}` 与 `vision_wasm_nosimd_internal.{js,wasm}` **两套都打进 npm 包**；`init()` 探测 WebAssembly SIMD 并选择匹配的一套，不支持 SIMD 的 WebView 仍可启动（GPU 可能回退 CPU）。可用 `init({ wasmBasePath })` 改用自托管的运行时。
- **WASM 资源位置**：第 5 节说需要手动把 4 个 wasm 文件放进 `frontendDist`。现状：运行时随 npm 包发布在 `dist/wasm/`，包内通过 `new URL("./wasm/…", import.meta.url)` 相对自身模块定位（Vite 开发期需 `optimizeDeps.exclude: ["tauri-plugin-mediapipe"]`）。
- **模型分发与错误语义**：模型仍由 Rust 侧从官方 MediaPipe 模型桶下载到 `<app_data_dir>/mediapipe/models` 并用固定 SHA256 校验（模型文件不在 GitHub Releases 上镜像）。下载内容校验失败或下载失败返回 `MP_MODEL_DOWNLOAD_FAILED`；**本地已缓存**文件校验失败才是 `MP_MODEL_CORRUPT`（下载允许时 `ensureModel` 会自愈重下）。离线场景可用 `importModel` / `createTask({ modelBytes })`，下载支持 `HTTPS_PROXY`/`HTTP_PROXY` 与系统根证书。模型大小统一为精确字节：`hand_landmarker.task` 7,819,105 B（≈7.5 MiB）、`gesture_recognizer.task` 8,373,440 B（≈8.0 MiB）。
- **模型管理 API**：1.0.0（自 1.0.0-rc.2 起）提供 `listModels()` / `removeModel()` / `downloadModel()` / `importModel()`（`0.1.0-alpha.3` 没有）；模型清单/错误码/权限冻结清单见 [docs/api-stability.md](./api-stability.md)。
- **预热**：第 5 节要求的预热已落地为 `createTask(..., { warmup: true })`（默认 `true`），创建任务后用合成帧跑一次并把耗时放到 `task.warmupMs`；`warmup: false` 可跳过。
- **性能数字口径**：本 ADR 表格中的 9ms / ≈111fps 是 M0 `spike/wasm-probe` 的 **VIDEO 模式、640×480 合成帧、GPU/WebGL、Apple M6** 实测；后续验收探针（`examples/hand-demo`，default profile）在 macOS Apple Silicon、GPU delegate 下测得中位约 11 ms / 约 55 fps，`windows-latest` CI 上（WebView2，CPU delegate，共享 runner）约 74 ms/帧、约 14 fps。这些数字都是示例实测而非基准承诺，条件与样本数见 [docs/e2e-probe.md](./e2e-probe.md) 与各探针代码。
- **平台验证现状**：Windows 已由 CI 验收探针验证（CPU delegate，必须门禁）；Linux 仍未验证 —— 无头 CI runner 的 WebKitGTK 没有 WebGL 上下文，MediaPipe 在 CPU delegate 下仍会触碰 WebGL，因此 Linux E2E 在 CI 中改为实验性、非阻断 job。
