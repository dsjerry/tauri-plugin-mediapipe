# Changelog

All notable changes to `tauri-plugin-mediapipe` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
with npm-style pre-release tags (`1.0.0-rc.2`).

`tauri-plugin-mediapipe` is published as **two halves that always carry the same
version string**:

| Half | File | Registry |
| --- | --- | --- |
| Rust crate `tauri-plugin-mediapipe` | `Cargo.toml` (`[package] version`) | crates.io |
| npm package `tauri-plugin-mediapipe` | `guest-js/package.json` (`version`) | npm |

`cargo test` runs `tests/version_sync.rs`, which fails if the two versions ever
drift apart. See [`docs/releasing.md`](./docs/releasing.md) for the release
checklist, [`docs/api-stability.md`](./docs/api-stability.md) for the frozen
public surface, and
[`docs/migration-0.1.0-alpha.3-to-1.0.md`](./docs/migration-0.1.0-alpha.3-to-1.0.md)
for upgrading from the old `alpha` line.

## [Unreleased]

## [1.0.0] — 2026-12-21

**First stable release.** The public API, error codes, permissions and commands
are frozen as documented in [`docs/api-stability.md`](./docs/api-stability.md).
Contains everything from `1.0.0-rc.1` / `1.0.0-rc.2` plus the final changes
below. Known limitations are documented in the READMEs: Linux WebKitGTK is not
verified (its E2E job is experimental and non-blocking), and the optional
pose/face probe checks output structure rather than detecting faces/bodies on
fixture images.

### Added

- Five vision tasks: `hand_landmarker`, `gesture_recognizer`, `pose_landmarker`,
  `face_detector` and `face_landmarker`, with a per-task adapter registry,
  typed results and strict option validation.
- Offline and custom models: `importModel(name, sourcePath)` and
  `createTask(kind, { modelBytes })`.
- Live task updates and stream controls: `updateTask`, `pauseStream`,
  `resumeStream`, `streamStats`, `setStreamSource`, `streamFrames`,
  `maxFps`/`signal`, plus `initInfo`/`isInitialized`.
- Release automation and drift checks: `scripts/check-release-consistency.mjs`,
  `scripts/check-docs.mjs`, `scripts/check-package-contents.mjs`, serial
  crates.io → npm publishing, automatic GitHub Release notes/checksums, MSRV
  1.92 gate, migration guide and Apache-2.0 third-party notices.

### Fixed

- Rust model cache: download size caps, TOCTOU-safe verification, shared
  download/remove lock, proxy (`HTTPS_PROXY`/`HTTP_PROXY`) and system root
  certificate support, generous deadlines and retries.
- JS lifecycle/streams: serialized task mutations vs stream ticks and
  `updateTask`/`processFrame`, monotonic stream timestamps, `dispose()` state
  reset, corrected error-code mapping, in-flight model-byte dedupe.

### Changed

- Model files are no longer mirrored on GitHub Releases (the rolling `models`
  release and the model attachments on older releases were removed).
  `ensureModel()` now downloads directly from the official MediaPipe model
  bucket with the same pinned SHA256 verification. In restricted networks set
  `HTTPS_PROXY` / `HTTP_PROXY` (system root certificates are supported), or ship
  the model files with your app via `importModel` / `createTask({ modelBytes })`.
  The `github-release` workflow job now only publishes generated release notes
  with the pinned model checksums.

## [1.0.0-rc.2] — 2026-12-21

**This is a release candidate.** It is published to crates.io and to npm
(npm dist-tag `next`); `latest` still points at `0.1.0-alpha.3`. The GitHub
Release is created automatically by the `release.yml` workflow with the five
model assets attached at the time (assets were later removed; see
[Unreleased]). The release closes the gap
between `1.0.0-rc.1` and `main`.

### Added (since rc.1)

- **Upgrade guide**: `docs/migration-0.1.0-alpha.3-to-1.0.md` covers
  installation and dist-tags, permission changes, error-code/behaviour changes,
  the five-task API, model cache layout, offline recipes and a pre-1.0
  checklist.
- **Consistency and drift checks**: `scripts/check-release-consistency.mjs`
  (all version locations + READMEs/API stability/releasing/CHANGELOG),
  `scripts/check-docs.mjs` (model manifest tables, export/type/error-code/
  command/permission counts against the source), and
  `scripts/check-package-contents.mjs` (crate file list and npm tarball
  contents, reused by CI and the release `verify` job).
- **Release automation**: `release.yml` runs `verify` → `publish-crate` →
  `publish-npm` serially, verifies the tag commit is an ancestor of
  `origin/main`, rejects non-tag non-dry-run dispatches, verifies the
  `THIRD_PARTY_NOTICES.md` tarball entry, and adds a `github-release` job that
  downloads the five model assets from the rolling `models` release, checks
  their SHA256 against `src/models.rs`, builds release notes from this
  changelog and attaches the five files.
- **MSRV gate and metadata**: real MSRV is Rust **1.92** (required by the
  locked `tauri` 2.13.x), enforced by a new MSRV CI job; `Cargo.toml` and
  `guest-js/package.json` descriptions/keywords cover all five tasks and
  vision; `documentation = "https://docs.rs/tauri-plugin-mediapipe"` added.
- **CI hardening**: `ci.yml` runs the consistency/docs scripts and shared
  package-content assertions; `e2e.yml` marks the Linux probe as an
  experimental, non-blocking job (headless WebKitGTK has no WebGL) while
  Windows remains the required gate; `ci-macos.yml` runs weekly on a schedule.
- **Third-party notices**: full Apache License 2.0 text + MediaPipe Tasks
  Vision attribution in `guest-js/THIRD_PARTY_NOTICES.md`, plus a root
  `THIRD_PARTY_NOTICES.md` mirrored for the crate.
- **Models and publishing**: all five manifest models are served from the
  rolling `models` release and attached to GitHub Releases; npm tarball ships
  `THIRD_PARTY_NOTICES.md`.

### Added (API)

- New task kinds and models: `pose_landmarker` (`pose_landmarker_lite.task`),
  `face_detector` (`blaze_face_short_range.tflite`) and `face_landmarker`
  (`face_landmarker.task`), all served from the rolling `models` release with
  pinned sizes/SHA256. The JS engine now dispatches through a per-task adapter
  registry (`guest-js/src/adapters.ts`); `ModelName`, `ResultFor<K>`, result
  types (`PoseResult`, `DetectionResult`, `FaceResult`, `Category`,
  `Blendshape`, `Face`, `Pose`, `Detection`) and per-task options
  were extended. `gesture_recognizer`'s official URL is pinned to `/float16/1/`.
- Offline & custom model workflows: Rust `import_model` command and JS
  `importModel(name, sourcePath)` (size + SHA256 verified, atomic write, new
  `allow-import-model` permission included in `mediapipe:default`), plus
  `createTask(kind, { modelBytes })` to run any compatible model bytes without
  the disk cache/IPC read.
- Runtime task updates and stream controls: `updateTask(task, options)` (hot
  threshold/count/output updates via MediaPipe `setOptions`, serialized with
  the task's mode lock), `pauseStream`, `resumeStream`, `streamStats`,
  `setStreamSource` and `streamFrames` (async iterable, `maxFps`/`signal`/
  `latestOnly`). `initInfo`/`isInitialized` are now runtime exports.
- `StartStreamOptions.maxFps` / `signal`; `FrameSource` accepts `ImageData` and
  `VideoFrame`; `CreateTaskOptions.modelBytes`; `numHands`/`numPoses`/`numFaces`
  are validated as integers 1–8.
- The three new model files are uploaded to the `models` GitHub release with
  their pinned SHA256 digests.

### Fixed

- Rust (Phase 0): downloads now honour `HTTPS_PROXY` / `HTTP_PROXY` and the
  system root certificate store (`ureq` features `proxy-from-env` +
  `native-certs`); per-source overall deadlines were relaxed to a 180 s floor
  scaled by file size with a 128 KiB/s assumption (covering 8 MB models on slow
  links), connect/read timeouts are explicit (15 s / 30 s), and Windows timeout
  tests are normalized so `fetch_enforces_overall_deadline` is platform
  independent.
- JS (Phase 0): stream ticks and `updateTask` are serialized per task so
  `setOptions` never interleaves with WASM inference; frames skip cleanly
  during the update and resume afterwards (covered by the probe's
  `stream_controls` live-update check and new unit tests).
- CI / E2E: the Linux acceptance probe is now an experimental non-blocking job
  (`continue-on-error`, headless WebKitGTK has no WebGL context) while Windows
  remains the required gate; the macOS workflow runs weekly on a schedule plus
  `workflow_dispatch`; docs and the probe document the split explicitly.
- Packaging / release: MSRV corrected from 1.77 to 1.92 (the locked `tauri`
  2.13.x requires it); release workflow jobs have timeouts, tag ancestry and
  dry-run guards, serialized crate→npm publishing, shared content assertions
  and an automatic GitHub Release with the five verified model assets.
- Rust: download responses are size-capped (OOM guard) with an overall deadline
  and limited 5xx/transient retries; `read_verified` no longer caches a stamp
  observed after a racing replacement; `remove_model` shares the per-model
  download lock and only removes stale temp files; verification cache entries
  are bound to the manifest SHA256/size; `resolve_local` maps a racing removal
  to `MP_MODEL_MISSING`; `init` publishes the models dir only after creating it;
  multi-source download failures report every source.
- JS: task mode switches / close are serialized per task (no IMAGE/VIDEO race,
  closed tasks consistently reject with `MP_TASK_CLOSED`); stream timestamps no
  longer reset across restarts; `dispose()` resets engine state so `init()` can
  run again; runtime model-name validation; `toMediaPipeError` parses `MP_*`
  codes before permission text and preserves `cause`; concurrent model-byte
  reads share one IPC call; option validation is strict; SIMD probing is
  cached.
- Docs/examples/CI: corrected README claims (npm git install, alpha.3 vs main
  APIs, download vs cached error codes, offline workflow, error tables,
  prerequisites, CSP), fixed the hand-demo state machine/probe scoring and
  error handling, lockfiles now resolve from registry.npmjs.org, added
  `THIRD_PARTY_NOTICES.md`, fixed the CI Node input and added permission-sync,
  crate-package and npm-tarball checks, and expanded the e2e probe.

## [1.0.0-rc.1] — 2026-12-14

**This is a release candidate.** It is published to crates.io and to npm
(npm dist-tag `next`); `latest` still points at `0.1.0-alpha.3`. The GitHub
Release is https://github.com/dsjerry/tauri-plugin-mediapipe/releases/tag/v1.0.0-rc.1
(pre-release, with the two `.task` model assets attached). The publish
itself runs from `.github/workflows/release.yml` with OIDC — crates.io
*Trusted Publishing* and the npm *Trusted Publisher* — so no registry token
is involved.

### Added

- `.github/workflows/release.yml`: a tag-driven release workflow that publishes
  both halves from GitHub Actions with **OIDC** — crates.io *Trusted
  Publishing* and the npm *Trusted Publisher* — so no `CARGO_REGISTRY_TOKEN`
  or `NPM_TOKEN` secret is needed. A `verify` job refuses to publish when the
  tag does not match the version, when the two halves disagree, or when any
  check fails; the npm dist-tag is chosen automatically (`next` for a
  pre-release, `latest` for a final version). The registry-side configuration
  (owner, repository, workflow filename, environment) is documented in
  [`docs/releasing.md`](./docs/releasing.md).
- Public API freeze: the npm exports, the `MP_*` error codes, the permission
  identifiers and the Rust command names are frozen as of this release
  candidate. The full inventory — with a *frozen* / *experimental* / *internal*
  marker per item — lives in [`docs/api-stability.md`](./docs/api-stability.md).
- [`docs/api-stability.md`](./docs/api-stability.md): the frozen 1.0 public
  surface, plus an explicit list of what is deliberately **not** in 1.0
  (training / custom models, AI Edge LLM inference, non-Tauri web builds,
  camera capture).
- [`docs/releasing.md`](./docs/releasing.md): the release checklist, the order
  of operations for publishing the npm package and the crates.io crate, how to
  keep the two versions identical, how to regenerate the permission schemas and
  the model table, how to attach the pinned `.task` SHA256 values to the GitHub
  Release, and the rollback procedure for a broken release.
- [`CHANGELOG.md`](./CHANGELOG.md): this file, reconstructing the alpha line
  from the git history.
- `tests/version_sync.rs`: an offline integration test (no network access)
  asserting that the `Cargo.toml` `[package] version` and the
  `guest-js/package.json` `version` are the same string, that both match the
  compiled crate version, and that the two packages keep the same name. It is
  picked up by plain `cargo test` and therefore runs in the existing CI job.
- `guest-js/scripts/check-version.mjs`: a Node-only twin of the Rust test, for
  contributors who cannot run `cargo`. It reads both files from the working
  tree and needs no network access.
- A real end-to-end acceptance probe in CI: `.github/workflows/e2e.yml` runs
  the existing probe (the same code the README calls "verified on macOS") on
  `ubuntu-latest` and `windows-latest`. The verdict comes from the
  `PROBE_RESULT` line only — a missing line is a failure, never a pass.
  `examples/hand-demo/scripts/run-probe.mjs` is the single entry point for CI
  and for humans, with stable exit codes (0 = PASS, 1 = FAIL, 2 = harness
  error, 3 = model/engine unavailable). See [`docs/e2e-probe.md`](./docs/e2e-probe.md).
- [`docs/e2e-probe.md`](./docs/e2e-probe.md): what the probe covers, how to run
  it locally on macOS / Linux / Windows, how to make it hermetic (offline),
  the per-platform limitations, and an explicit list of what is still
  unverified.
- The **`ErrorCode` type is now exported from the package root**
  (`export type { ErrorCode } from "./errors.js";`). It used to be reachable
  only indirectly, as `typeof ErrorCodes[keyof typeof ErrorCodes]` or
  `MediaPipeError["code"]`. The export is type-only — the 14 runtime exports
  are unchanged. Two guards keep it from being dropped again:
  `guest-js/test/types/export-surface.ts` (a `tsc --noEmit` fixture that
  fails to compile without the export, wired into `npm test` through the new
  `npm run check:types` script) and `guest-js/test/errorcode.test.mjs`
  (asserts the generated `dist/index.d.ts` re-exports `ErrorCode` and that
  the runtime export list is still exactly the 14 frozen ones).

### Changed

- Version bumped from `0.1.0-alpha.4` to `1.0.0-rc.1` in **both**
  `Cargo.toml` and `guest-js/package.json`. The two strings are identical, as
  required by the dual-package layout. `guest-js/package-lock.json` was
  refreshed with `npm install --package-lock-only` and records the same
  version.
- The status of the project moved from *pre-alpha* to *release candidate*. The
  plugin is feature-complete and its API is frozen; what is still missing is
  published-artifact evidence on Windows and Linux (macOS is the platform that
  was verified during development).

### Removed

- Nothing. The alpha API is preserved; see the *Breaking changes* note below.

### Breaking changes

- None relative to `0.1.0-alpha.4`. The API that the alphas exposed is the API
  that is frozen for 1.0. The only deliberate behaviour change of the alpha
  line happened in `0.1.0-alpha.4` and is listed under that release.

### Known gaps (not in 1.0)

- The crate on crates.io carries no `permissions/schemas/schema.json`: the
  schema is generated by `build.rs` and excluded from the package, so IDE
  capability autocompletion does not work for the published crate.
- Windows and Linux have no platform-verification evidence yet; the CI jobs
  exist and run the probe there, but no run on those platforms has been
  observed yet. The release decision must not claim those platforms as
  verified until that evidence is in.
- The README files were updated to the release-candidate status and version in
  this change; they still need the model table regenerated from
  `src/models.rs` if the model set changes before the tag is cut.

## [0.1.0-alpha.4] — 2026-12-11

Reconstructed from `git log` (commit `36bc25c`). **Not published** — the alpha
line stopped at `0.1.0-alpha.3` on the registries; `0.1.0-alpha.4` was the
version carried by the working tree.

### Added

- Rust commands `list_models` and `remove_model`, plus the `force` argument on
  `download_model`. Both new commands get autogenerated permissions
  (`allow-list-models` / `deny-list-models`, `allow-remove-model` /
  `deny-remove-model`) and are part of the `mediapipe:default` permission set.
- npm exports `downloadModel()`, `listModels()` and `removeModel()`.
- New error codes `MP_STREAM_RUNNING` and `MP_INVALID_ARGUMENT`.
- `Task.numHands` and the `models` manifest on `InitInfo`; `ModelEntry` now
  carries the SHA256, the expected size and the actual size of a cached model.
- Both WASM builds (SIMD and no-SIMD) ship inside the npm package, with a
  SIMD probe at `init()` time.
- 22 guest-js unit tests and 12 Rust tests.

### Changed

- Tauri payloads are serialized as `camelCase`, so `init().modelsDir` and
  `listModels()` now match the TypeScript types.
- SHA256 verification is cached per process and keyed by a tamper-evident
  stamp (size + mtime + kernel change time + inode / Windows change time): an
  unchanged model is hashed at most once, and a same-size rewrite with a
  rolled-back `mtime` is no longer served as verified.
- `read_model` reads the file once and hashes the buffer instead of hashing
  and re-reading; the guest side caches model bytes per model.
- Concurrent downloads of the same model are single-flighted and write through
  unique temp files plus an atomic rename.
- A failed `init()` is retryable instead of poisoning every later call.

### Breaking changes

- `processFrame()` on a task that is streaming now rejects with
  `MP_STREAM_RUNNING` instead of silently switching the task back to IMAGE
  mode. Call `stopStream()` first.
- `MP_MODEL_CORRUPT` is now also raised for a size mismatch, not only for a
  digest mismatch.
- The `mediapipe:default` permission set grew `allow-list-models` and
  `allow-remove-model`.

## [0.1.0-alpha.3] — 2026-12-03

Commit `ee00060` (tagged `v0.1.0-alpha.3`).

### Fixed

- npm packaging: keep a single README at the package root, so the registry
  page shows the intended text.

## [0.1.0-alpha.2] — 2026-12-03

Commit `3c1c410`. The `v0.1.0-alpha.2` tag was never pushed — only
`v0.1.0-alpha.3` exists as a tag in this repository.

### Added

- A dedicated README inside the npm package directory — npm only reads the
  README at the package root, so the package needed its own copy.

### Changed

- `repository.url` in `guest-js/package.json` normalized so `npm publish` stops
  warning about it.

## [0.1.0-alpha.1] — 2026-12-02

Commit `f0c8f7f` — the first implementation of the plugin. The
`v0.1.0-alpha.1` tag was never pushed — only `v0.1.0-alpha.3` exists as a tag
in this repository.

### Added

- Rust crate half: the commands `init`, `ensure_model`, `download_model` and
  `read_model`; the model cache under the app data dir; SHA256-verified,
  atomic writes; the download order *local copy → this repository's GitHub
  Releases → the official MediaPipe bucket*.
- npm (`guest-js`) half: the exports `init`, `ensureModel`, `createTask`,
  `processFrame`, `startStream`, `stopStream`, `closeTask` and `dispose`; the
  `MP_*` error codes; the GPU→CPU delegate fallback; the warm-up frame; the
  latest-frame-only stream loop. The MediaPipe WASM runtime ships inside the
  package.
- Permissions: `mediapipe:default` (offline: init, ensure-model, read-model)
  and the `mediapipe:allow-download` / `mediapipe:deny-download` aliases.
- Example app `examples/hand-demo` with a `?probe=1` acceptance run.
- CI on Linux, Windows and macOS.

### Notes

- Verified end to end on macOS (Apple Silicon, WKWebView): 21 landmarks per
  hand, 17–20 ms per static frame, ~65 fps on a video stream. Windows and
  Linux were not tested at this point either.

[Unreleased]: https://github.com/dsjerry/tauri-plugin-mediapipe/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/dsjerry/tauri-plugin-mediapipe/compare/v1.0.0-rc.2...v1.0.0
[1.0.0-rc.2]: https://github.com/dsjerry/tauri-plugin-mediapipe/compare/v1.0.0-rc.1...v1.0.0-rc.2
[1.0.0-rc.1]: https://github.com/dsjerry/tauri-plugin-mediapipe/compare/v0.1.0-alpha.3...v1.0.0-rc.1
[0.1.0-alpha.4]: https://github.com/dsjerry/tauri-plugin-mediapipe/commit/36bc25c
[0.1.0-alpha.3]: https://github.com/dsjerry/tauri-plugin-mediapipe/compare/v0.1.0-alpha.2...v0.1.0-alpha.3
[0.1.0-alpha.2]: https://github.com/dsjerry/tauri-plugin-mediapipe/commit/3c1c410
[0.1.0-alpha.1]: https://github.com/dsjerry/tauri-plugin-mediapipe/commit/f0c8f7f
