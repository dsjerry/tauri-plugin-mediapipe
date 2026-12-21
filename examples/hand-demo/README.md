# hand-demo —— tauri-plugin-mediapipe 的最小示例

一个刻意保持很小的 Tauri v2 应用，用来演示 `tauri-plugin-mediapipe` 的完整链路：
Rust 侧注册插件 + 权限，JS 侧 `init()` → `ensureModel()` → `createTask()` →
静态图推理 / 视频流推理 / 手势识别，以及 `listModels()` / `removeModel()` 的模型缓存管理。
它同时也是仓库的**验收探针**载体（`src/probe.ts`），CI 里的 E2E 探针跑的就是这个应用。

> 示例本身不发布：它通过 `file:../../guest-js` 与 `path = "../../.."` 直接引用本仓库的两个半边。

## 前置条件

| 需求 | 说明 |
|---|---|
| Rust | MSRV **1.92**（由锁定的 `tauri` 2.13.x 要求；stable 即可） |
| Node.js | 包声明 `>= 18`；CI 在 **Node 22** 上跑 |
| Linux 系统库 | `libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev`（无头探针另需 `xvfb xauth dbus-x11`） |
| macOS | Xcode command line tools |
| Windows | WebView2 Runtime（Windows 10/11 与 `windows-latest` 通常已自带） |

## 运行

```bash
cd examples/hand-demo
npm ci                    # prepare 会自动在 ../../guest-js 里执行 npm ci + npm run build
npm run tauri dev         # 打开桌面窗口
```

首次 `npm ci` 会顺带安装并构建插件的 JS 半边（`package.json` 的 `prepare`），所以会慢一些；
它要求本仓库的 `guest-js/` 在相对路径 `../../guest-js` 上。

交互界面有 5 个按钮，按顺序对应真实应用的调用顺序：

1. **init + ensure model** —— `init()`、`ensureModel("hand_landmarker")`、`createTask(...)`；
   模型缓存目录与版本会打印在右侧日志里。
2. **detect on image** —— 对 `public/hand.jpg` 跑一次 `processFrame(task, bitmap)`，画出 21 个关键点。
3. **stream (synthetic video)** —— 用 `<canvas>.captureStream()` 喂一个 `<video>`（不需要摄像头），
   `startStream(task, video, cb, { onError })` 持续出帧；再点 **stop stream** 停止。
4. **gesture on image** —— 追加 `gesture_recognizer` 任务，与手部任务并存，跑一次手势识别后关闭它。

模型下载需要 `capabilities/default.json` 里的 `mediapipe:allow-download` 权限；
去掉它应用就完全离线（见下面“离线运行”）。

## 验收探针（`MP_PROBE`）

探针是**同一套代码**在 `MP_PROBE=1` 时跑的一段脚本化验收（`src/probe.ts`）：
依次验证 `init` → 模型本地/下载/复用 → `createTask` 预热 → 11 帧静态图 →
视频流（含 `processFrame`/第二次 `startStream` 在流式期间的 `MP_STREAM_RUNNING`、
停止后不再来帧）→ 流控（`streamStats`、`pauseStream`/`resumeStream` 暂停零帧与恢复增长、
`setStreamSource`、`streamFrames` 迭代取帧后 `break` 清理）→ 运行时 `updateTask`（合法更新与
非法/只读选项的 `MP_INVALID_ARGUMENT`）→ 手势与并发任务 → 其余三个模型
（`pose_landmarker`/`face_detector`/`face_landmarker`）的 `ensureModel`/`listModels`/
`importModel` → 三个新任务创建与推理结构、`modelBytes` 路径及空字节拒绝 → 生命周期错误码，
最后打印一行 `PROBE_RESULT PASS/FAIL`。首次运行 `extra_models` 会下载约 10 MB 的新模型（需要联网或预置缓存）。

### 开关从哪来

`vite.config.ts` 里的小插件在 `MP_PROBE=1` 时往 `index.html` 的 `<head>` 注入：

```html
<script>window.__MP_PROBE = true; window.__MP_PROBE_MODELS = false; …</script>
```

`main.ts` 检测到 `window.__MP_PROBE` 就改为加载 `./probe.ts`（不是通过 `?probe=1` 查询串 ——
Tauri 窗口打开的是 `tauri.conf.json` 里的裸 `devUrl`，查询串传不进去）。
探针通过 `POST /__report` 把每个步骤回传给 Vite 开发服务器，终端里以 `REPORT: …` 打印。

### 环境变量

| 变量 | 含义 |
|---|---|
| `MP_PROBE=1` | 启用探针模式（必须；同时启用 Vite 的 `/__report` 中继） |
| `MP_PROBE_MODELS=1` | 额外执行**破坏性**的模型缓存往返：`listModels()` → `removeModel("gesture_recognizer")` → 确认 `MP_MODEL_MISSING` → `ensureModel` 重新下载 → 确认恢复。**需要联网** |
| `MP_PROBE_DELEGATE=GPU\|CPU` | 强制 MediaPipe delegate（默认用插件默认值 GPU，并允许自动回退）。无头 Linux CI 强制 `CPU` |
| `MP_PROBE_PROFILE=default\|ci` | 性能预算档位。`default` 是 macOS/Apple Silicon/GPU 校准值（静态帧中位 < 25 ms、视频流 ≥ 25 fps）；`ci` 放宽两项硬件相关预算（< 200 ms、≥ 10 fps），所有功能断言不变 |
| `MP_PROBE_SOAK=<秒>` | 视频流浸泡时长（默认 15 秒） |
| `MP_PROBE_TIMEOUT` / `MP_PROBE_OUTPUT` | 仅 `run-probe.mjs` 使用：超时秒数 / 日志输出路径 |

### 三种跑法

```bash
# 1) 交互式开发 + 探针（POSIX shell）
MP_PROBE=1 npm run tauri dev
MP_PROBE=1 MP_PROBE_MODELS=1 npm run tauri dev     # 额外跑模型删除 + 重下

# Windows PowerShell
$env:MP_PROBE="1"; npm run tauri dev
# Windows cmd.exe
set MP_PROBE=1 && npm run tauri dev

# 2) 推荐的一行命令（跨平台，CI 同款）
node examples/hand-demo/scripts/run-probe.mjs
node examples/hand-demo/scripts/run-probe.mjs --delegate CPU --profile ci --soak 10
node examples/hand-demo/scripts/run-probe.mjs --models
```

`scripts/run-probe.mjs` 负责 `npm ci`、`npm run build`、`cargo build`，再以 `MP_PROBE=1` 启动
`npm run tauri dev` 并捕获输出，把 `PROBE_RESULT` 行换算成退出码：

| 退出码 | 含义 |
|---|---|
| `0` | `PROBE_RESULT PASS` |
| `1` | `PROBE_RESULT FAIL`：探针跑了，但有断言不成立 |
| `2` | 跑不起来 / 超时 / 没有 `PROBE_RESULT` 行 |
| `3` | 模型或引擎不可用：没走到推理（缺失、损坏、下载失败或引擎启动失败） |

Linux 无头环境会自动套 `xvfb-run` + `dbus-run-session`。CI 中 Linux 探针是**实验性、非阻断** job
（无头 WebKitGTK 无 WebGL 上下文，目前探针会失败）；**Windows 才是必须的 E2E 门禁**。
完整选项与各平台说明见 [`docs/e2e-probe.md`](../../docs/e2e-probe.md)。

> `package.json` 里**没有** `npm run probe` 脚本：旧脚本 `MP_PROBE=1 vite` 既不能跨平台，
> 也只启动 Vite 而没有启动 Tauri 窗口。请用上面的 `MP_PROBE=1 npm run tauri dev` 或 `run-probe.mjs`。
>
> 探针输出格式（`PROBE_RESULT PASS/FAIL`、`REPORT: {"step":…}` 行）被 `run-probe.mjs` 与 CI 解析，
> 修改 `probe.ts` 时不要改这些行的格式。

### 离线运行

模型不随包分发。要做完全离线运行：

1. 在联网机器上准备五个模型文件（`hand_landmarker.task`、`gesture_recognizer.task`、
   `pose_landmarker_lite.task`、`blaze_face_short_range.tflite`、`face_landmarker.task`，
   文件名与清单一致，内容必须与固定 SHA256 一致）；
2. 放进应用数据目录的模型缓存目录（macOS 示例：`~/Library/Application Support/com.dsjerry.hand-demo/mediapipe/models`；
   Linux：`~/.local/share/com.dsjerry.hand-demo/mediapipe/models`；Windows：`%APPDATA%\com.dsjerry.hand-demo\mediapipe\models`）；
3. 从 `src-tauri/capabilities/default.json` 删掉 `"mediapipe:allow-download"`；
4. 再跑 `npm run tauri dev` 或探针：本地校验命中即可推理，不会触网。

APK/安装包里随应用分发模型也是同理：首次启动时把文件复制到 `init()` 返回的 `modelsDir` 即可
（`ensureModel` 没有路径参数）。具体命令见 [docs/e2e-probe.md §4](../../docs/e2e-probe.md#4-making-the-probe-hermetic-offline)。

## 当模板复用

这个示例和本仓库有三处耦合，复制到自己的应用时清理掉即可：

1. **依赖来源**：`package.json` 里的
   `"tauri-plugin-mediapipe": "file:../../guest-js"` 改成从 npm 安装（`npm install tauri-plugin-mediapipe@next`），
   `src-tauri/Cargo.toml` 里的 `tauri-plugin-mediapipe = { path = "../../.." }` 改成版本依赖
   （`cargo add tauri-plugin-mediapipe --version 1.0.0-rc.2`）。
2. **仓库脚本与探针**：删掉 `src/probe.ts`、`scripts/run-probe.mjs`、`package.json` 的 `prepare`
   脚本（它固定写死了 `npm --prefix ../../guest-js ci && npm --prefix ../../guest-js run build`）；
   在 `src/main.ts` 里删掉 `window.__MP_PROBE` 分支及其类型声明；在 `vite.config.ts` 里删掉
   `probeSink()` 插件和 `optimizeDeps`/`server.fs.allow` 之外与探针相关的部分。
   （`vite.config.ts` 的 `optimizeDeps: { exclude: ["tauri-plugin-mediapipe"] }` **要保留** ——
   包按模块相对路径定位 WASM 运行时，依赖预打包会破坏它；生产构建不需要这条。）
3. **权限清单**：`src-tauri/capabilities/default.json` 保留 `core:default` 与 `mediapipe:default`；
   需要联网下载模型才加 `mediapipe:allow-download`，离线应用去掉它。

其余部分就是最小可用的插件接线：`src-tauri/src/lib.rs` 一行 `.plugin(tauri_plugin_mediapipe::init())`，
前端 `init()` / `ensureModel()` / `createTask()` / `processFrame()` / `startStream()`。

## CSP 与摄像头注意事项

- **CSP**：本示例的 `src-tauri/tauri.conf.json` 设置了 `"csp": null`，只为让 demo 简单。
  生产应用应配置 CSP：MediaPipe 需要编译 WebAssembly，`script-src` 必须包含 `'wasm-unsafe-eval'`；
  若用 `blob:` 喂帧（`canvas.captureStream()` / 摄像头）需允许 `media-src blob:`，并保留 Tauri 的
  `ipc:` / `asset:` 源。最小配置示例见根目录 README 的 *Content Security Policy (CSP)* 一节。
- **摄像头**：示例**不使用摄像头** —— 视频流用一张 `hand.jpg` 在 `<canvas>` 上移动后
  `captureStream(30)` 喂给 `<video>`，所以无需相机权限、在 CI 无头环境也能跑。
  真实应用若要开摄像头：前端 `getUserMedia` 在 macOS 的 WKWebView 里不可靠；更稳的是 Rust 侧用
  `nokhwa` 采集，再在 `Info.plist` 声明 `NSCameraUsageDescription`（详见根目录 README 的 *Camera* 一节）。
  无论哪种方式，插件只做推理，不负责开摄像头。

## 相关文档

- 根 README（中英）：[README.md](../../README.md) / [README.zh-CN.md](../../README.zh-CN.md)
- npm 包文档：[guest-js/README.md](../../guest-js/README.md) / [中文](../../guest-js/docs/README.zh-CN.md)
- 验收探针细节：[docs/e2e-probe.md](../../docs/e2e-probe.md)
- 引擎选型 ADR：[docs/adr-0001-engine-path.md](../../docs/adr-0001-engine-path.md)
