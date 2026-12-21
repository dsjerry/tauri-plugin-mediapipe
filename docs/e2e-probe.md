# E2E probe — the real acceptance run

The plugin claims *"implemented end to end and verified on macOS"*. That claim is
backed by an **automated acceptance probe**: the example app
(`examples/hand-demo`) runs a scripted MediaPipe session inside the Tauri
WebView and prints a verdict line.

This document describes what the probe covers, how to run it on each platform,
what CI does with it, and what is still unverified.

- Probe source: [`examples/hand-demo/src/probe.ts`](../examples/hand-demo/src/probe.ts)
- Runner (used by CI **and** by humans): [`examples/hand-demo/scripts/run-probe.mjs`](../examples/hand-demo/scripts/run-probe.mjs)
- CI workflow: [`../.github/workflows/e2e.yml`](../.github/workflows/e2e.yml)

---

## 1. What the probe covers

The probe is not a smoke test. It drives the whole public API of the plugin in
the order a real app would use it and asserts on the results:

| Phase | What it does | What it asserts |
|---|---|---|
| `init` | `init()` — loads the WASM runtime, asks Rust for the model cache dir | the cache dir exists, the manifest is readable |
| `ensure_model` | `ensureModel("hand_landmarker", { download: false })` first, then with download | the local-only lookup fails with `MP_MODEL_MISSING` on a cold cache, the download succeeds, `download_model(force: false)` reuses the verified cache |
| `create_task` | `createTask("hand_landmarker", …)` | the task is created, the delegate is the requested one, the warm-up frame runs |
| `static` | 11 frames of `public/hand.jpg` (plus a 720×480 re-render) | exactly **21 landmarks**, at least **one hand**, normalized x/y coordinates inside the frame margin (-0.2…1.2) with finite z, `handednessScore` in 0…1, and the per-frame latency is inside the profile's budget |
| `stream` | `startStream()` over a `<video>` fed by `canvas.captureStream()` (no camera needed) | the stream delivers frames with a hand in them, **both halves** of the soak are inside the profile's fps budget (`min(fpsFirstHalf, fpsSecondHalf)`), `stopStream()` returns `true` and **no frame arrives after the stop**, `processFrame()` while streaming is rejected with `MP_STREAM_RUNNING`, a second stream is rejected with `MP_STREAM_RUNNING` |
| `stream_controls` | restarts a stream on the same live hand task using the `stream` phase's canvas as source, then `streamStats()`, `pauseStream()` / `resumeStream()`, `setStreamSource()` (second 640×480 canvas with the hand image), `stopStream()`, `streamFrames(task, src, { maxFps: 30 })` until 2 frames and `break`, plus a start/stop cleanup pass | stats are non-null with `frames > 0`, `paused === false`, `avgProcessingMs >= 0`; **no frame arrives while paused** and stats report `paused === true`; frames grow after resume and stats report `paused === false`; `setStreamSource` returns `true` and frames keep arriving; `streamFrames` yields ≥ 2 valid frames (`hands` array, finite `timestampMs`, increasing `frameIndex`, `processingMs >= 0`) and `break` stops/unregisters the stream (`stopStream() === false` afterwards) |
| `live_update` | `updateTask(task, { minHandDetectionConfidence: 0.3 })` on the live hand task, then `processFrame()` on the hand image, then two invalid updates (`numHands: 99`, `delegate: "CPU"` cast) | the valid update succeeds and at least one hand is still detected; both invalid updates reject with `MP_INVALID_ARGUMENT`; `task.numHands` is unchanged |
| `stream_controls` (live update) | `updateTask(task, { minHandDetectionConfidence: 0.3 })` while the stream is running | the update resolves without error, frames keep flowing afterwards, and `streamStats().lastError` stays `null` (stream ticks are serialized with task updates) |
| `gesture` | `ensureModel("gesture_recognizer")`, a second task next to the first one | a gesture is recognised (non-empty `categoryName`, score in (0, 1]), the hand task still answers while the gesture task is alive, the gesture task still answers afterwards |
| `extra_models` | `ensureModel()` for `pose_landmarker`, `face_detector` and `face_landmarker`; `listModels()`; `importModel("face_detector", <cached face_detector path>)`; `listModels()` again | all 5 manifest models are `cached` before and after the import; `importModel` returns `name === "face_detector"`, `size === 229746` and a non-empty `path` |
| `extra_tasks` | `createTask()` + one `processFrame()` + `closeTask()` each for `pose_landmarker` (`numPoses: 1`), `face_detector` (`minFaceDetectionConfidence: 0.5`) and `face_landmarker` (`numFaces: 1`); a `face_detector` task built from `modelBytes` read via `read_model`; an empty `modelBytes: new Uint8Array(0)` | each task uses the requested delegate (or a valid `GPU`/`CPU` value when no delegate is forced); results are structurally valid (`poses` array with 33 landmarks per pose, `detections` array, `faces` array with 478 landmarks per face); the `modelBytes` task is created, detects with a `detections` array and closes; the empty `modelBytes` call rejects with `MP_INVALID_ARGUMENT` |
| `lifecycle` | unknown model (`not_a_model_xyz`), `closeTask()`, `processFrame()` on a closed task, `updateTask()` on a closed task, `pauseStream()` / `resumeStream()` / `setStreamSource()` on a closed task, `startStream()` on a closed task, `streamStats()` (recorded, may be the last cached snapshot), `dispose()` | `MP_UNKNOWN_MODEL` / `MP_TASK_CLOSED` / `MP_TASK_CLOSED`; the three stream controls return `false`; `startStream()` rejects with `MP_TASK_CLOSED`; after `dispose()` `processFrame()` rejects with `MP_NOT_INITIALIZED` (the engine state is reset, so a later `init()` starts fresh) |

The verdict is a single line:

```
PROBE_RESULT PASS {…}      → everything held
PROBE_RESULT FAIL at step 'ensure_model': MP_MODEL_MISSING: …   → something did not hold
```

Each phase is also reported on its own (`REPORT: {"step":"static", …}`), which
is what the runner uses to tell *"inference actually ran"* from *"the model
never arrived"*.

### Performance profiles

The two latency assertions (median frame time, stream fps) are hardware
dependent, so they are grouped in a **profile**. Every *functional* assertion is
identical in all profiles.

| Profile | median frame | min fps | used by |
|---|---|---|---|
| `default` | < 25 ms | ≥ 25 | local runs — calibrated on macOS, Apple Silicon, **GPU** delegate (measured: 11 ms, 55 fps) |
| `ci` | < 200 ms | ≥ 10 | the CI jobs — shared runners, **CPU** delegate only (measured on the same Mac with the CPU delegate: 35 ms, 37 fps) |

The profile is selected with `MP_PROBE_PROFILE=ci` (or `--profile ci`). The
`default` profile is unchanged from the original acceptance run, so a local
`PROBE_RESULT PASS` still means the same thing it always did.

---

## 2. Running it locally

One entry point for every platform — the same script CI uses:

```bash
cd examples/hand-demo
node scripts/run-probe.mjs
```

It does the whole thing: `npm ci` (which also builds `guest-js` through the
`prepare` script), `npm run build` (tsc + vite), `cargo build` for `src-tauri`,
then `MP_PROBE=1 npm run tauri dev` until the page prints a `PROBE_RESULT` line.

### Options

| Option | Meaning |
|---|---|
| `--timeout <sec>` | hard timeout for the probe run (default `900`) |
| `--soak <sec>` | stream soak seconds (default `15`) |
| `--delegate GPU\|CPU` | force the MediaPipe delegate (default: the plugin's own default, GPU with automatic CPU fallback) |
| `--profile default\|ci` | performance profile (default `default`) |
| `--models` | also run the destructive model-cache round trip (remove + re-download) |
| `--skip-install` | do not run `npm ci` |
| `--skip-build` | do not run the frontend / Rust builds |
| `--output <file>` | where to capture the app output (default `probe-run.log` in the app dir) |

The same knobs exist as environment variables: `MP_PROBE_TIMEOUT`,
`MP_PROBE_SOAK`, `MP_PROBE_DELEGATE`, `MP_PROBE_PROFILE`, `MP_PROBE_MODELS=1`,
`MP_PROBE_OUTPUT`.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | **PASS** — the page printed `PROBE_RESULT PASS` |
| `1` | **FAIL** — the page printed `PROBE_RESULT FAIL`: the probe ran, an acceptance assertion did not hold |
| `2` | **HARNESS ERROR** — no verdict at all: `npm ci`/build failed, the app never started, the timeout expired, or the captured output contains no `PROBE_RESULT` line |
| `3` | **MODEL / ENGINE UNAVAILABLE** — the probe ran but never reached inference: the model was missing / corrupt / could not be downloaded, or the engine could not start |

Code `3` exists so that *"the model was not there"* can never be confused with
*"the plugin works"* — it is a failure, never a pass.

### Per platform

**macOS** — nothing special is needed, the WKWebView runs the WASM engine with
the GPU delegate:

```bash
cd examples/hand-demo && node scripts/run-probe.mjs
```

**Linux (experimental)** — the WebView needs an X server and the Tauri system libraries. In CI the Linux probe is an **experimental, non-blocking job** (headless WebKitGTK has no WebGL context; see §5–6); Windows is the required E2E gate:

```bash
sudo apt-get install -y libwebkit2gtk-4.1-dev libgtk-3-dev \
  libayatana-appindicator3-dev librsvg2-dev xvfb xauth dbus-x11 \
  fonts-liberation fonts-dejavu-core
cd examples/hand-demo && node scripts/run-probe.mjs --delegate CPU --profile ci
```

On a headless machine the runner detects the missing `DISPLAY` and starts the
app itself under `xvfb-run` (wrapped in `dbus-run-session` when available), so
no `xvfb-run` wrapper is needed by hand. If `xvfb-run` is missing the runner
stops with exit code `2` and says so — it never pretends to have run.

**Windows** — WebView2 has to be installed (it is preinstalled on GitHub's
`windows-latest` images and on any current Windows 10/11):

```powershell
cd examples/hand-demo
node scripts/run-probe.mjs --delegate CPU --profile ci
```

PowerShell and `cmd` work the same way; the runner only needs `node`, `npm`,
`cargo` and a WebView2 runtime.

---

## 3. What CI does

Workflow: [`.github/workflows/e2e.yml`](../.github/workflows/e2e.yml) → job
**`Probe (windows-latest)`** (required gate) and **`Probe (ubuntu-latest)`**
(experimental, `continue-on-error`, non-blocking: headless WebKitGTK has no
WebGL context).

Each job:

1. installs the Tauri system dependencies (Linux) — the same list as `ci.yml`
   plus `xvfb`, `xauth`, `dbus-x11`, Mesa and some fonts — and checks that the
   WebView2 runtime is present (Windows);
2. builds the example app: `npm ci`, `npm run build` (tsc + vite) and
   `cargo build --manifest-path examples/hand-demo/src-tauri/Cargo.toml`;
3. runs the probe non-interactively with a hard timeout (15 min) and captures
   stdout/stderr into `examples/hand-demo/probe-run.log`;
4. decides the job result **from the `PROBE_RESULT` line**, not from the exit
   code alone:

```bash
if grep -qE 'PROBE_RESULT PASS' "$OUT"; then
  verdict="PASS"
else
  verdict="FAIL"
fi
…
if [ "$verdict" != "PASS" ]; then
  echo "::error::the probe did not print 'PROBE_RESULT PASS' on ${{ matrix.os }}"
  tail -n 80 "$OUT"
  exit 1
fi
if [ "$rc" -ne 0 ]; then
  echo "::error::the probe harness exited with $rc although a PROBE_RESULT PASS line was found"
  exit 1
fi
```

A **missing** `PROBE_RESULT` line is therefore a failure (exit code `2` from
the runner, `1` from the job). The probe step never uses `|| true`.

The runner writes `examples/hand-demo/probe-run.log.summary.json` next to the
log; the workflow appends it and the `PROBE_RESULT` lines to the job summary
and uploads both as an artifact (`probe-output-<os>`, always, even on failure).

### GPU delegate on CI

The GPU delegate needs a working WebGL2 stack:

- **Linux / WebKitGTK in a container** — no usable GPU delegate (no GPU, no
  hardware WebGL in the headless WebKit). The job therefore forces
  **`--delegate CPU`** explicitly. The probe asserts that the task really runs
  on the requested delegate, so a silent fallback to something else fails the
  run instead of hiding it.
- **Windows / WebView2 on a runner** — the runner has no real GPU either (the
  rasterizer is software), so the job also forces `--delegate CPU`. Use
  *Actions → E2E probe → Run workflow → `delegate: GPU`* to try the GPU path on
  a runner.

### If the WebView cannot run at all

If the Linux WebView never reaches the probe, the runner exits with code `2`
(*harness error*) after the timeout, prints the tail of the captured log and
the job **fails** — but because the Linux job is marked `continue-on-error` in
CI, that failure is visible (with uploaded logs) without blocking the workflow;
Windows remains the required gate. There is no "skip" path that would let a
broken platform pass silently: an unusable platform is a red job, not a green
one.

---

## 4. Making the probe hermetic (offline)

### What needs the network

| Step | Network? |
|---|---|
| `npm ci` (example app + `guest-js`) | yes — the npm registry |
| `cargo build` | yes — crates.io (unless the crates are already vendored/cached) |
| model download (`ensureModel`) | yes — the official MediaPipe model bucket (or a pre-populated cache / `importModel`) |
| the inference itself | **no** — everything runs in the WebView |

The model files are the only runtime network dependency:

| Model | File | Size |
|---|---|---|
| `hand_landmarker` | `hand_landmarker.task` | 7 819 105 B |
| `gesture_recognizer` | `gesture_recognizer.task` | 8 373 440 B |
| `pose_landmarker` | `pose_landmarker_lite.task` | 5 777 746 B |
| `face_detector` | `blaze_face_short_range.tflite` | 229 746 B |
| `face_landmarker` | `face_landmarker.task` | 3 758 596 B |

They are verified against a **pinned SHA256** from the plugin's manifest
(`MODELS` in `src/models.rs`) before they are used, so a pre-placed file must be
byte-identical to the released one.

### Pre-placing the models (offline run)

The plugin looks for the models in `<app data dir>/mediapipe/models/`. For the
example app (`identifier: com.dsjerry.hand-demo`) that is:

| Platform | Model cache dir |
|---|---|
| macOS | `~/Library/Application Support/com.dsjerry.hand-demo/mediapipe/models` |
| Linux | `~/.local/share/com.dsjerry.hand-demo/mediapipe/models` |
| Windows | `%APPDATA%\com.dsjerry.hand-demo\mediapipe\models` |

The probe's `extra_models` phase ensures the three additional models
(`pose_landmarker`, `face_detector`, `face_landmarker`, ~9.8 MB together), so a
first run needs network access or a cache pre-placed with all **five** files
below — the `importModel` check copies the cached `face_detector` file onto
itself, so it works offline once that file is present.

To make the probe fully offline:

1. download the five model files once (from the official MediaPipe bucket,
   the same bytes the plugin would fetch);
2. copy them into the cache dir above, keeping the file names;
3. drop the `mediapipe:allow-download` permission from
   `examples/hand-demo/src-tauri/capabilities/default.json` — with it gone the
   plugin refuses to touch the network and only ever uses the local files;
4. run the probe: it now uses the cached models and never downloads.

```bash
MODELS="$HOME/Library/Application Support/com.dsjerry.hand-demo/mediapipe/models"   # macOS
mkdir -p "$MODELS"
curl -L -o "$MODELS/hand_landmarker.task" \
  https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task
curl -L -o "$MODELS/gesture_recognizer.task" \
  https://storage.googleapis.com/mediapipe-models/gesture_recognizer/gesture_recognizer/float16/1/gesture_recognizer.task
curl -L -o "$MODELS/pose_landmarker_lite.task" \
  https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task
curl -L -o "$MODELS/blaze_face_short_range.tflite" \
  https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite
curl -L -o "$MODELS/face_landmarker.task" \
  https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task
```

(Do this **once** on a machine that has network; the files are then part of the
image/cache you copy onto the offline machine.)

In CI the same thing can be done with one extra step before the probe —
download the files into the app data dir of the runner, and the probe then
runs without touching the network for models. The job as it stands does *not*
do this: it downloads the models through the plugin, which exercises the
download path as well.

### The probe tells you which case you are in

The runner's summary and `probe-run.log.summary.json` distinguish the cases:

| `classification` | Exit | Meaning |
|---|---|---|
| `pass` | 0 | everything held |
| `assertion-failure` | 1 | inference ran, an assertion did not hold |
| `model-unavailable` | 3 | the model was missing / corrupt / could not be downloaded |
| `inference-not-reached` | 3 | the probe failed before a single frame was processed (e.g. the engine could not start) |
| `no-result` | 2 | no `PROBE_RESULT` line at all — the app never reached the probe |

---

## 5. Known limitations

### Linux / WebKitGTK

- **No GPU delegate.** The headless WebKitGTK in CI has no usable WebGL2 path,
  so the CPU delegate is used. The CPU delegate is roughly 3× slower per frame
  than the GPU delegate on the same machine (35 ms vs 11 ms median) — that is
  why CI uses the `ci` performance profile.
- **Software rendering only.** The runner sets
  `WEBKIT_DISABLE_COMPOSITING_MODE=1`, `WEBKIT_DISABLE_DMABUF_RENDERER=1` and
  `LIBGL_ALWAYS_SOFTWARE=1` and runs the app under `xvfb-run`.
- **No camera.** The probe never asks for a camera: the stream phase uses a
  `<video>` element fed by `canvas.captureStream()`. Camera capture in a
  container is untested.
- The example app needs the Tauri system libraries listed in `ci.yml`.

### Windows / WebView2

- **No real GPU on a CI runner.** WebView2 falls back to a software
  rasterizer; the GPU delegate is therefore not exercised in CI.
- WebView2 must be installed (preinstalled on `windows-latest`).
- The probe's `video.play()` path can behave differently from WKWebView: the
  probe already falls back to the canvas as the frame source when the video
  element does not reach `readyState >= 2`, and reports which source it used
  (`stream.source`).

### macOS

- The GPU delegate is the default and is what the `default` performance
  profile was calibrated with.
- `getUserMedia` is unreliable in WKWebView — the probe does not use it.

---

## 6. What is still unverified

### Observed results

| Platform | CI job | Result |
| --- | --- | --- |
| macOS (Apple Silicon, WKWebView) | manual, local | **PASS** — GPU delegate, 21 landmarks, 11 ms median frame, ~60 fps |
| Windows (`windows-latest`, WebView2) | `Probe (windows-latest)` | **PASS** — CPU delegate, 21 landmarks, `Open_Palm` 0.65, every lifecycle error code correct, ~74 ms median frame, ~14 fps on the shared runner |
| Linux (`ubuntu-latest`, WebKitGTK under Xvfb) | `Probe (ubuntu-latest)` — **experimental / non-blocking** | **FAIL** — the model downloads and the task is created, but the first frame dies with `TypeError: undefined is not an object (evaluating 'GLctx.activeTexture')`: headless WebKitGTK has no WebGL context, and MediaPipe touches it even on the CPU delegate. Known environment limitation; the CI job is `continue-on-error` so its logs stay visible without blocking merges |

The Linux failure is a *WebGL availability* problem, not a plugin bug: the
WebKitGTK build in a headless container has no GL context, and MediaPipe's
graph setup calls into WebGL before the CPU delegate takes over. The fixes
worth trying are all on the runner side: a software GL stack
(`mesa-utils`, `libgl1-mesa-dri`, `libegl-mesa0`), not disabling WebKit's
compositing mode, or a WebKitGTK build with SwiftShader.

- **The GPU delegate on Linux and Windows.** Only the CPU delegate is covered
  by the CI jobs today. The GPU path on WebKitGTK/WebView2 is untested.
- **Camera capture.** No platform is verified with a real camera; the probe
  uses a synthetic video source.
- **The exact performance of Linux/Windows.** The CI numbers are printed in
  the job summary, but they are the numbers of a shared runner on a given day,
  not a benchmark.
- **The first CI run on a fresh runner.** The jobs were written against the
  documented behaviour of `ubuntu-latest` / `windows-latest`; if a runner image
  changes (new WebKitGTK, new WebView2), the job fails loudly rather than
  silently — check the artifact (`probe-output-<os>`) and the job summary.
- **Multi-hand detection.** The probe's hand photo contains one hand; the
  `numHands: 2` option is exercised but never with two hands in the frame.
- **Detection counts for the new tasks.** The probe creates all five task kinds
  and checks the result structure of `pose_landmarker`, `face_detector` and
  `face_landmarker` on the hand photo, but it does **not** assert detections on
  a real face or full-body photo — the hand image usually yields zero poses,
  faces or detections, so only the array/landmark shape is verified. Add a
  portrait/body fixture before claiming detection quality for these tasks.
- **New models need a first download.** `extra_models` downloads
  `pose_landmarker`, `face_detector` and `face_landmarker` (~9.8 MB together)
  on a cold cache; that phase needs network access (or the five files
  pre-placed in the cache dir, see §4) even though the inference itself never
  touches the network.
