# spike/ — 引擎路径探针

M0 决策门（[ADR-0001](../docs/adr-0001-engine-path.md)）的实测代码。**不是发布物**，只用来复现数据。

| 目录 | 路径 | 结论 |
|---|---|---|
| `wasm-probe/` | A · `@mediapipe/tasks-vision` 跑在 Tauri WKWebView 里 | **选中**，单帧中位 9ms（Apple M6） |
| `sidecar-probe/` | B · Python sidecar（stdin/stdout JSON 协议） | 达标，作为回退保留 |

## 复现 A 路径

```bash
cd spike/wasm-probe
npm install                 # 需与 src-tauri/Cargo.toml 的 tauri 版本同 minor
./setup-wasm.sh             # 复制 WASM 运行时到 public/wasm
cargo tauri dev             # 页面每一步都会 POST /__report，终端里看 REPORT: 行
```

模型文件 `hand_landmarker.task` 放到 `public/` 下：优先从[本仓库 Releases](https://github.com/dsjerry/tauri-plugin-mediapipe/releases) 获取，没有则按 [ADR](../docs/adr-0001-engine-path.md) 记录的官方地址与 SHA256 自行获取校验。模型不进仓库。

`vite.config.ts` 里的 `REQ:` / `REPORT:` 中间件是为了在没有桌面控制工具时诊断页面而加的，正常开发可以删掉。

## 复现 B 路径

```bash
cd spike/sidecar-probe
uv venv --python 3.12 && source .venv/bin/activate
uv pip install mediapipe pyinstaller
python bench.py .                                   # venv 直跑（gesture_recognizer.task 同样放本目录，来源同上）
./build.sh && python bench.py dist/mediapipe-sidecar  # 打包产物
```

`isolate.sh` + `probes/` 是定位 PyInstaller 冷启动 8s 根因（matplotlib 字体缓存）的隔离实验。

## 已知坑

见 ADR 第 7 节：Tauri npm/crate 版本要对齐、`devUrl` 用 `127.0.0.1`、tasks-vision 只有命名导出。
