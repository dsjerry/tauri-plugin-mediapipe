# Third-party notices

`tauri-plugin-mediapipe` (the npm package, and the Rust crate that ships with the
same name) is licensed under MIT. It depends on and redistributes the following
third-party software.

## MediaPipe Tasks Vision

The npm package bundles the MediaPipe Tasks Vision **WASM runtime** in
`dist/wasm/`:

- `vision_wasm_internal.js`
- `vision_wasm_internal.wasm`
- `vision_wasm_nosimd_internal.js`
- `vision_wasm_nosimd_internal.wasm`

These files are copied unmodified from the
[`@mediapipe/tasks-vision`](https://www.npmjs.com/package/@mediapipe/tasks-vision)
npm package (pinned to `0.10.22-rc.20250304`) by `scripts/copy-wasm.mjs` during
the build, so that `init()` can load the runtime from the package itself
instead of a CDN. `@mediapipe/tasks-vision` is also a runtime dependency of the
package.

| Item | Value |
| --- | --- |
| Project | MediaPipe (Google AI Edge) — <https://github.com/google-ai-edge/mediapipe> |
| Package | `@mediapipe/tasks-vision` — <https://www.npmjs.com/package/@mediapipe/tasks-vision> |
| License | Apache License 2.0 — <https://www.apache.org/licenses/LICENSE-2.0> |
| License text (upstream) | <https://github.com/google-ai-edge/mediapipe/blob/master/LICENSE> |
| Copyright | © Google LLC / The MediaPipe Authors |

The bundled WASM/JS runtime is distributed under the Apache License, Version
2.0. You may obtain a copy of the License at the link above. Unless required by
applicable law or agreed to in writing, software distributed under the License
is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
KIND, either express or implied.

## Model files (not bundled)

The `.task` model files (`hand_landmarker.task`, `gesture_recognizer.task`) are
**not** included in this package. They are downloaded at runtime from this
repository's GitHub Releases or the official MediaPipe model bucket, are
verified against pinned SHA256 digests, and are distributed by Google under
their own terms. See the repository README for the model table and the pinned
digests.

## Development-only dependencies

The package's `dependencies` / `peerDependencies` / `devDependencies` in
`package.json` (for example `@tauri-apps/api` and `typescript`) are not
redistributed in the npm tarball; their licenses are listed in their own
packages.
