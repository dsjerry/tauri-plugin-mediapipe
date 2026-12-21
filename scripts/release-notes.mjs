#!/usr/bin/env node
// Builds GitHub Release notes for a version from CHANGELOG.md + src/models.rs.
//
//   node scripts/release-notes.mjs <version> <output-file>
//
// The notes contain the `## [<version>]` section of CHANGELOG.md followed by
// the five pinned model SHA256 values and links to the npm/crates.io releases.
// Used by the `github-release` job in release.yml.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseModels } from "./check-docs.mjs";

const [version, outFile] = process.argv.slice(2);
if (!version || !outFile) {
  console.error("usage: node scripts/release-notes.mjs <version> <output-file>");
  process.exit(2);
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
const lines = changelog.split(/\r?\n/);
const start = lines.findIndex((l) => l.startsWith(`## [${version}]`));
if (start === -1) {
  console.error(`CHANGELOG.md has no "## [${version}]" section`);
  process.exit(1);
}
let end = lines.length;
for (let i = start + 1; i < lines.length; i++) {
  if (lines[i].startsWith("## [")) {
    end = i;
    break;
  }
}
const section = lines.slice(start, end).join("\n").trim();

const models = parseModels();
if (models.length === 0) {
  console.error("src/models.rs: no MODELS entries parsed");
  process.exit(1);
}

const table = [
  "| Model | File | Size (bytes) | SHA256 |",
  "| --- | --- | ---: | --- |",
  ...models.map((m) => `| \`${m.name}\` | \`${m.file}\` | ${m.size} | \`${m.sha256}\` |`),
].join("\n");

const notes = `${section}

---

## Model checksums

Model files are not attached to this release; \`ensureModel()\` downloads them
from the official MediaPipe model bucket (or use \`importModel\` /
\`createTask({ modelBytes })\` for offline use). Verify a download with
\`shasum -a 256 <file>\` (or \`Get-FileHash -Algorithm SHA256 <file>\` on Windows)
against these pinned values (identical to \`src/models.rs\`):

${table}

## Packages

- npm: [\`tauri-plugin-mediapipe@${version}\`](https://www.npmjs.com/package/tauri-plugin-mediapipe/v/${version})
- crates.io: [\`tauri-plugin-mediapipe ${version}\`](https://crates.io/crates/tauri-plugin-mediapipe/${version})
`;

writeFileSync(outFile, notes);
console.log(`wrote release notes for ${version} to ${outFile}`);
