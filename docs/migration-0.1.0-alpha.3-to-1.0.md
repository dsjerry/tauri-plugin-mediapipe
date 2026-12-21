# 从 `0.1.0-alpha.3` 迁移到 `1.0`（rc.2 / 1.0.0）

本指南面向已经在用 npm `latest`（目前仍指向 `0.1.0-alpha.3`）的用户，说明升级到 `1.0` 系列（当前发布候选版 `1.0.0-rc.2`，最终版 `1.0.0`）时需要做哪些改动。英文术语与 API 名称保持原样，代码可直接复制。

> 冻结后的 1.0 公共 API 清单见 [`api-stability.md`](./api-stability.md)；发布流程见 [`releasing.md`](./releasing.md)；完整变更见 [`../CHANGELOG.md`](../CHANGELOG.md)。

---

## 1. 安装与版本

`0.1.0-alpha.3` 是旧的 alpha 线，**没有**以下 API：

- `listModels()` / `removeModel()` / `downloadModel()`
- `ensureModel()` 的损坏缓存自愈（alpha.3 只做本地查找 + 下载）
- `importModel()`、`createTask({ modelBytes })`、`updateTask()`
- 流控 `pauseStream()` / `resumeStream()` / `streamStats()` / `setStreamSource()` / `streamFrames()`
- 三个新任务：`pose_landmarker`、`face_detector`、`face_landmarker`（alpha.3 只有手部与手势两个模型）

`latest` dist-tag 目前仍是 `0.1.0-alpha.3`（直到 `1.0.0` 正式发布才会移动）。要使用本文档描述的 1.0 API，请安装 `@next`，并让 Rust crate 与 npm 包**同版本**：

```bash
# JS / npm
npm install tauri-plugin-mediapipe@next      # 当前解析到 1.0.0-rc.2（1.0.0 发布后可用 @latest / 不写 tag）

# Rust crate —— 必须与 npm 包版本一致
cargo add tauri-plugin-mediapipe --version 1.0.0-rc.2
```

`npm install tauri-plugin-mediapipe@alpha` 仍然解析到 `0.1.0-alpha.3`，不要用它跟随新文档。未来 `1.0.0` 正式发布后，Rust 与 npm 都应切到 `1.0.0`（`cargo add tauri-plugin-mediapipe --version 1.0.0` / `npm install tauri-plugin-mediapipe@latest`）。

Rust 与 npm 必须同版本：`init()` 返回的 `InitInfo.version` 是 **Rust crate 版本**，两个半边不一致会让日志与行为难以排查。`tests/version_sync.rs` 与 `node guest-js/scripts/check-version.mjs` 在仓库内强制这一点。

> 从仓库 `main` 跟踪开发版：Rust 可用 `cargo add --git https://github.com/dsjerry/tauri-plugin-mediapipe tauri-plugin-mediapipe`；npm 包没有可用的 `git+…` 安装路径（仓库根无 `package.json`、`guest-js/dist` 被 gitignore），请本地 `cd guest-js && npm ci && npm run build && npm pack` 后安装生成的 `.tgz`。

---

## 2. 权限变化

在 `src-tauri/capabilities/default.json` 中：

```json
{
  "identifier": "default",
  "windows": ["main"],
  "permissions": ["core:default", "mediapipe:default", "mediapipe:allow-download"]
}
```

- **`mediapipe:default` 覆盖的本地能力变多了**：`allow-init`、`allow-ensure-model`、`allow-read-model`、`allow-list-models`、`allow-remove-model`、`allow-import-model`（即除联网下载外的全部磁盘操作）。使用 1.0 的 `listModels` / `removeModel` / `importModel` 时不需要额外授权。
- **`mediapipe:allow-download` 仍是唯一联网权限**（允许 `download_model`；下载源顺序为本地缓存 → 本仓库 GitHub Releases → 官方 MediaPipe 模型桶）。删除它后插件完全离线：只能使用本地缓存、`importModel` 或 `modelBytes`。
- `mediapipe:allow-download-model` 是 `download_model` 命令的自动生成名别名（与 `allow-download` 等价），文档推荐 `mediapipe:allow-download`；`deny-*` 变体同样存在。
- 推理（`createTask` / `processFrame` / 流 / `updateTask`）完全在 WebView 内执行，**不需要任何权限**；插件也没有摄像头权限需求（摄像头由应用自己负责）。

从 alpha.3 升级时，多数应用保留原来的 `mediapipe:default` 即可；用到下载再加 `mediapipe:allow-download`。

---

## 3. 行为与错误码变化

完整列表（16 个 `MP_*` 错误码）见 [`api-stability.md §3`](./api-stability.md#3-mp_-error-codes)。

### 流与 `processFrame`

- 任务正在流式处理时调用 `processFrame(task, frame)` 会以 **`MP_STREAM_RUNNING`** 拒绝；先 `stopStream(task)` 或结束 `streamFrames` 迭代。
- 同一任务重复开流（`startStream` / `streamFrames` 共享单流互斥）也会以 **`MP_STREAM_RUNNING`** 拒绝。
- `MP_STREAM_NOT_RUNNING` 仅表示内部 VIDEO 模式不匹配，**不是**“流已暂停”；暂停/恢复用 `pauseStream` / `resumeStream`，它们返回 boolean。

### 模型错误语义

| 场景 | 错误码 |
| --- | --- |
| 本地没有模型，且 `ensureModel(name, { download: false })` | `MP_MODEL_MISSING` |
| 本地没有模型，未授予 `mediapipe:allow-download` | `MP_DOWNLOAD_NOT_ALLOWED`（或 `ensureModel(..., { download: false })` 时为 `MP_MODEL_MISSING`） |
| **下载**得到的字节大小/SHA256 校验失败（所有源都失败） | `MP_MODEL_DOWNLOAD_FAILED` |
| **本地已缓存**文件大小/SHA256 校验失败 | `MP_MODEL_CORRUPT`；允许下载时 `ensureModel` 会删掉坏文件并重新下载（自愈） |
| `importModel(name, sourcePath)` 源文件大小/SHA256 与清单不匹配 | `MP_MODEL_CORRUPT`（不覆盖已有有效缓存） |
| 模型名不是五个清单模型之一 | `MP_UNKNOWN_MODEL` |

现在的五个模型名是：`hand_landmarker`、`gesture_recognizer`、`pose_landmarker`、`face_detector`、`face_landmarker`。未知名称会以 `MP_UNKNOWN_MODEL` 拒绝，错误信息会列出已知模型。

`listModels()` 返回的每个 `ModelEntry.error` 是 `null` 或 `MP_MODEL_MISSING` / `MP_MODEL_CORRUPT`，可用来区分“未缓存”和“缓存损坏”。`importModel` 读不到源文件返回 `MP_IO`，`sourcePath` 为空/非字符串返回 `MP_INVALID_ARGUMENT`，成功后清除该模型名的内存字节缓存。

### `init` / `dispose` 语义

- `init()` 可重复调用（幂等）；失败后可重试。
- `dispose()` 关闭所有任务与流、释放 WASM 引擎并重置引擎状态；**`dispose()` 之后可以再次 `init()`**（alpha.3 之后的一个重要修复）。
- 新增运行期导出 `initInfo()`（上一次成功 `init()` 的 `InitInfo`，初始化前/`dispose()` 后为空）与 `isInitialized()`（是否已成功初始化）。`dispose()` 后 `initInfo().cached` 为空、`isInitialized()` 为 `false`，未初始化时调用需初始化的 API 仍以 `MP_NOT_INITIALIZED` 拒绝。

### 选项校验更严格（`MP_INVALID_ARGUMENT`）

以下非法输入现在都以 `MP_INVALID_ARGUMENT` 拒绝（以前可能被忽略或产生未定义行为）：

- 数量 `numHands` / `numPoses` / `numFaces`：必须是 **1–8 的整数**（不能是 0、9、小数或字符串）。
- 阈值（如 `minHandDetectionConfidence`）：必须是 **0–1 的数字**。
- 布尔开关（`warmup`、`cacheModelBytes`、`outputFaceBlendshapes`、`outputFacialTransformationMatrixes`）：必须是真正的 `boolean`。
- `delegate`：只能是 `"GPU"` 或 `"CPU"`。
- `modelBytes`：必须是非空 `Uint8Array`（空数组、字符串等拒绝）。
- `importModel` 的 `sourcePath`：非空字符串。
- 流选项：`maxFps` 为正的有限数字、`latestOnly` 为 boolean、`signal` 为合法 `AbortSignal`；传给 `startStream` 的 `signal` 若已 aborted 则拒绝。
- `updateTask`：options 必须是非 null 对象，不能带仅创建期字段（`delegate`、`warmup`、`cacheModelBytes`、`modelBytes`、`runningMode`、`baseOptions`、`modelAssetBuffer`），数值/布尔校验同上；已关闭任务以 `MP_TASK_CLOSED` 拒绝，未知 id 为 `MP_TASK_NOT_FOUND`，未 `init()` 时先校验参数再报 `MP_NOT_INITIALIZED`。`updateTask` 不会重载模型，也不会切换 IMAGE/VIDEO 模式；`Task` 上的存储配置只在 `setOptions()` 成功后更新。

---

## 4. 新能力速览

### 五个任务与 `ResultFor<K>`

| `ModelName` | 默认模型文件 | 结果类型 `ResultFor<K>` |
| --- | --- | --- |
| `hand_landmarker` | `hand_landmarker.task` | `HandResult` |
| `gesture_recognizer` | `gesture_recognizer.task` | `GestureResult`（`HandResult & { gestures }`） |
| `pose_landmarker` | `pose_landmarker_lite.task` | `PoseResult`（`poses[].landmarks` 33 点 + `worldLandmarks`；不暴露分割 mask） |
| `face_detector` | `blaze_face_short_range.tflite` | `DetectionResult`（`detections[]`，含 `boundingBox` / `categories` / `keypoints`） |
| `face_landmarker` | `face_landmarker.task` | `FaceResult`（`faces[]`，478 关键点 + 可选 52 blendshapes / 16 元素 `transformationMatrix`） |

`processFrame(task, frame)` 根据 `task.kind` 返回对应的 `ResultFor<K>`（传入 `Task<K>` 可获得类型推断；只传 id 时返回联合类型/需要自行收窄）。`createTask(kind, opts)` 支持所有五种 `kind`。

### 离线能力

```ts
import { init, importModel, ensureModel, createTask } from "tauri-plugin-mediapipe";

await init();
// 1) 把随应用分发的、与清单匹配的模型导入缓存（只动磁盘，无需 allow-download）
const imported = await importModel("hand_landmarker", "/path/to/app/resources/hand_landmarker.task");
console.log(imported.path, imported.size);

// 2) 之后可完全离线使用
await ensureModel("hand_landmarker", { download: false });

// 3) 任意兼容的模型字节直接创建任务（跳过磁盘缓存与 read_model IPC，不落盘、不进内存字节缓存）
const custom = await createTask("pose_landmarker", { modelBytes: customPoseTaskBytes });
```

- `importModel(name, sourcePath)` 只接受五个清单模型名，且文件大小/SHA256 必须与 `src/models.rs` 清单一致（见仓库 README 模型表）；适合把官方模型预先放进应用安装包。
- `createTask(kind, { modelBytes })` 可加载自训练/更大变体的兼容 `.task` 字节，但 `kind` 仍需与模型类型匹配，且 `modelBytes` 必须是非空 `Uint8Array`。

### 运行时更新任务

```ts
import { updateTask } from "tauri-plugin-mediapipe";

// 不重载模型、不切换 IMAGE/VIDEO 模式，仅调用 MediaPipe setOptions(partial)
await updateTask(task, { numHands: 1, minHandDetectionConfidence: 0.7 });
```

`UpdateTaskOptions` 是 `CreateTaskOptions` 中可热更新的子集：数量、置信度阈值、人脸输出开关（`outputFaceBlendshapes`、`outputFacialTransformationMatrixes`）；与任务类型无关但合法的选项会被忽略。

### 流控制与帧源

```ts
import {
  startStream, stopStream, pauseStream, resumeStream, streamStats,
  setStreamSource, streamFrames,
} from "tauri-plugin-mediapipe";

await startStream(task, video, onResult, {
  maxFps: 15,
  signal: controller.signal,       // AbortSignal 可取消流
  onError: (e) => console.error(e),
});

pauseStream(task);                 // 停 RAF，保留 VIDEO 模式与任务时间戳
resumeStream(task);                // 恢复，不重复 setOptions
const stats = streamStats(task);   // frames/skippedFrames/fps/avgProcessingMs/lastError/paused...
setStreamSource(task, canvas);     // 热换源，重置该源去重状态，不倒退时间戳
const returned = stopStream(task); // 没有流时返回 false

// 异步迭代器（与 startStream 共享单流互斥）
for await (const { result, timestampMs, frameIndex, processingMs } of
  streamFrames(task, video, { maxFps: 10, latestOnly: true, signal: controller.signal })) {
  // 处理 result；break 会正常结束并清理流
}
```

`latestOnly` 默认 `true`（只保留最新未读结果，丢弃的帧计入 `skippedFrames`）；`false` 时按顺序缓冲最多 64 帧，超出丢最旧。`FrameSource` 新增支持 `ImageData` 与 `VideoFrame`（原有 `HTMLVideoElement` / `HTMLCanvasElement` / `OffscreenCanvas` / `ImageBitmap` / `HTMLImageElement` 不变）。

---

## 5. 模型与缓存

模型文件不随 crate 或 npm 包分发。五个模型及其大小/SHA256 见根 README 的 [Models & offline](../README.md#models--offline)（中文：[模型与离线](../README.zh-CN.md#模型与离线)）。

- 缓存目录：**`<app_data_dir>/mediapipe/models`**（每个平台的应用数据目录由 Tauri 提供；`await init()` 返回的 `info.modelsDir` 是绝对路径，`info.cached` 是当前校验通过的模型名）。
- 文件名固定为：`hand_landmarker.task`、`gesture_recognizer.task`、`pose_landmarker_lite.task`、`blaze_face_short_range.tflite`、`face_landmarker.task`。
- **旧缓存兼容**：alpha.3 已有 `hand_landmarker.task` 和 `gesture_recognizer.task` 两个缓存文件；升级到 1.0 后文件名、大小、SHA256 与清单一致，继续直接命中本地副本，无需重新下载或迁移。新模型（pose / face detector / face landmarker）按 `ensureModel()` 下载或 `importModel()` 导入即可。
- 校验结果有进程内缓存（大小/修改时间/inode/变更时间不变时每个模型每次进程最多哈希一次）；缓存不落盘，冷启动会重新校验一次。
- Rust 侧下载支持标准 `HTTPS_PROXY` / `HTTP_PROXY` 环境变量与系统根证书（企业代理/自签名 CA 场景）；每个源的下载总超时按文件大小缩放且至少 180 s（8 MB 模型至少 180 s）。底层 ureq 2 不解析 `NO_PROXY`。

### 完全离线配方

1. 在联网机器领取五个模型文件（本仓库 `models` release 或官方 MediaPipe 模型桶），核对 SHA256；
2. 有两种分发方式（任选其一）：
   - **随应用打包**：把文件放进应用资源目录，首次启动时对每个模型调用 `importModel(name, bundledPath)`；
   - **直接预置缓存**：把文件复制到 `<app_data_dir>/mediapipe/models/`（文件名必须与清单一致），或直接复制到 `init()` 返回的 `modelsDir`；
3. 从能力配置中移除 `mediapipe:allow-download`；
4. 代码中调用 `ensureModel(name, { download: false })` 或直接用已缓存模型 `createTask(name)`；需要任意兼容字节时用 `createTask(kind, { modelBytes })`，全程不触网。

---

## 6. 迁移检查清单（1.0 前必做）

- [ ] Rust crate 与 npm 包升级到同一版本：`cargo add tauri-plugin-mediapipe --version 1.0.0-rc.2` + `npm install tauri-plugin-mediapipe@next`（1.0.0 发布后用 `1.0.0` / `@latest`）。
- [ ] 检查能力配置：需要本地模型管理保留 `mediapipe:default`；需要联网下载才加 `mediapipe:allow-download`；离线应用删除 `mediapipe:allow-download`。
- [ ] 处理 `processFrame` 与流的互斥：流运行期间不要再调用 `processFrame`（会得到 `MP_STREAM_RUNNING`）；同一任务只开一个流。
- [ ] 检查错误处理：下载失败按 `MP_MODEL_DOWNLOAD_FAILED` 处理，本地缓存损坏按 `MP_MODEL_CORRUPT` 处理（`ensureModel` 在允许下载时会自愈）；未知模型名统一为 `MP_UNKNOWN_MODEL`。
- [ ] 如依赖 `dispose()` 后重新 `init()`，确认使用 1.0（可重新初始化）；需要读取当前状态时改用 `initInfo()` / `isInitialized()`。
- [ ] 校验传给 `createTask` / `updateTask` / `startStream` / `streamFrames` / `importModel` 的参数：数量 1–8 整数、阈值 0–1、布尔值必须是 boolean、`modelBytes` 非空 `Uint8Array`、`updateTask` 不传创建期字段，否则会得到 `MP_INVALID_ARGUMENT`。
- [ ] 若以前手工探测模型文件名/路径：改为使用 `listModels()` + `initInfo().modelsDir`；旧的两个模型缓存文件无需删除，新的三个模型通过 `ensureModel` 或 `importModel` 补齐。
- [ ] 离线应用：在构建期把五个模型文件随包分发并调用 `importModel`（或直接预置缓存目录），确认移除 `allow-download` 后仍能 `ensureModel(..., { download: false })` 与推理。
- [ ] 如使用自定义模型：把 `createTask(kind, { modelBytes })` 从 alpha 的 workaround 迁移到正式 API（注意 `modelBytes` 不落盘、不缓存）。
- [ ] 更新 README/文档中的版本、`@alpha` 引用与错误码表；参考本仓库的 [README](../README.md) / [API 稳定性](./api-stability.md) / [CHANGELOG](../CHANGELOG.md)。
- [ ] 最后在目标平台跑一次最小烟雾测试：`init()` → `ensureModel`（或 `importModel`）→ `createTask` → `processFrame` → 流/`updateTask`（如用到）→ `closeTask` / `dispose()`。
