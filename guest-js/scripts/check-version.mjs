// Version-consistency check — the Node-only twin of `tests/version_sync.rs`.
//
// The plugin ships as two packages that must always carry the same version
// string: the Rust crate (`Cargo.toml`, `[package] version`) and the npm
// package (`guest-js/package.json`, `version`). This script compares them
// straight from the working tree; it needs no network access and no build.
//
//   node guest-js/scripts/check-version.mjs
//
// Exit code 0 = in sync, 1 = mismatch (or a file could not be read).

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const guestDir = join(here, "..");
const rootDir = join(guestDir, "..");

/** Reads the `version` of the `[package]` table in `Cargo.toml`. */
function cargoPackageVersion(text) {
  let inPackage = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inPackage = line === "[package]";
      continue;
    }
    if (!inPackage) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    if (line.slice(0, eq).trim() !== "version") continue;
    return line
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
  }
  return null;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

const failures = [];
const warnings = [];

const cargoTomlPath = join(rootDir, "Cargo.toml");
const packageJsonPath = join(guestDir, "package.json");
const lockPath = join(guestDir, "package-lock.json");

let cargoVersion = null;
let npmVersion = null;
let lockVersion = null;

try {
  cargoVersion = cargoPackageVersion(readFileSync(cargoTomlPath, "utf8"));
} catch (e) {
  failures.push(`cannot read ${cargoTomlPath}: ${e.message}`);
}

try {
  npmVersion = readJson(packageJsonPath).version ?? null;
} catch (e) {
  failures.push(`cannot read ${packageJsonPath}: ${e.message}`);
}

try {
  lockVersion = readJson(lockPath).version ?? null;
} catch (e) {
  // The lock file is optional for this check; a missing one is not a failure.
  lockVersion = null;
}

if (cargoVersion === null) failures.push(`${cargoTomlPath} has no [package] version`);
if (npmVersion === null) failures.push(`${packageJsonPath} has no version`);

if (cargoVersion && npmVersion && cargoVersion !== npmVersion) {
  failures.push(
    `version mismatch: Cargo.toml says "${cargoVersion}", guest-js/package.json says "${npmVersion}"`,
  );
}

if (lockVersion !== null && npmVersion !== null && lockVersion !== npmVersion) {
  // The lock file only mirrors the version; npm refreshes it on the next
  // install. A stale value is worth reporting, but it is not a broken release:
  // the crate and the published package are the two that must agree.
  warnings.push(
    `version mismatch: guest-js/package.json says "${npmVersion}", guest-js/package-lock.json says "${lockVersion}" ` +
      `(run "npm install --package-lock-only" in guest-js/ to refresh it)`,
  );
}

if (failures.length > 0) {
  console.error("version check FAILED");
  for (const f of failures) console.error(`  - ${f}`);
  for (const w of warnings) console.warn(`  ! ${w}`);
  process.exit(1);
}

for (const w of warnings) console.warn(`warning: ${w}`);
console.log(`version check OK: crate and npm package both say "${cargoVersion}"`);
