#!/usr/bin/env node
// Verifies a directory of downloaded model files against src/models.rs.
//
//   node scripts/verify-models.mjs <dir>
//
// Optional utility: verifies a local directory of model files (for example a
// pre-populated cache or an offline bundle) against src/models.rs.
// Exits 0 when every manifest model exists with the exact size and SHA256.

import { verifyModelsDir } from "./check-docs.mjs";

const dir = process.argv[2];
if (!dir) {
  console.error("usage: node scripts/verify-models.mjs <models-dir>");
  process.exit(2);
}

const { models, errors } = verifyModelsDir(dir);
if (errors.length > 0) {
  console.error(`model verification FAILED for ${dir}:`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
for (const m of models) {
  console.log(`  ok  ${m.file}  ${m.size} B  ${m.sha256}`);
}
console.log(`verified ${models.length} model files against src/models.rs`);
