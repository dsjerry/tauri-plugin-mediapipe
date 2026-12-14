import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import * as api from "../dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * The error-code union must be reachable from the package root. Types do not
 * exist at runtime, so the check reads the generated declaration file — the
 * same `.d.ts` a consumer sees. The type-level counterpart lives in
 * `test/types/export-surface.ts` and is checked with `tsc --noEmit`.
 */
test("the package root re-exports the ErrorCode type", () => {
  const dts = readFileSync(join(here, "..", "dist", "index.d.ts"), "utf8");
  assert.match(
    dts,
    /export type \{[^}]*\bErrorCode\b[^}]*\}/,
    "dist/index.d.ts must re-export the ErrorCode type from the package root",
  );
});

test("the runtime exports are exactly the 14 frozen ones", () => {
  assert.deepEqual(Object.keys(api).sort(), [
    "ErrorCodes",
    "MediaPipeError",
    "closeTask",
    "createTask",
    "dispose",
    "downloadModel",
    "ensureModel",
    "init",
    "listModels",
    "processFrame",
    "removeModel",
    "startStream",
    "stopStream",
    "toMediaPipeError",
  ]);
});
