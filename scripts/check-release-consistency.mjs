#!/usr/bin/env node
// Release consistency check — fails (exit 1) on any version/name drift.
//
//   node scripts/check-release-consistency.mjs
//
// Checks:
//   * Cargo.toml [package] version and name
//   * guest-js/package.json version and name
//   * guest-js/package-lock.json root + packages[""] (+ packages["../../guest-js"])
//   * examples/hand-demo/package-lock.json packages["../../guest-js"].version
//   * examples/hand-demo/src-tauri/Cargo.lock tauri-plugin-mediapipe entry
//   * README.md, README.zh-CN.md, guest-js/README.md,
//     guest-js/docs/README.zh-CN.md, examples/hand-demo/README.md
//   * docs/api-stability.md, docs/releasing.md
//   * CHANGELOG.md has a `## [<version>]` heading
//
// No third-party dependencies, no network access.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const failures = [];
const warnings = [];

function read(rel) {
  try {
    return readFileSync(join(root, rel), "utf8");
  } catch (e) {
    failures.push(`cannot read ${rel}: ${e.message}`);
    return null;
  }
}

function readJson(rel) {
  const text = read(rel);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch (e) {
    failures.push(`cannot parse ${rel} as JSON: ${e.message}`);
    return null;
  }
}

/** Reads a key from the [package] table of Cargo.toml. */
function cargoPackageValue(text, key) {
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
    if (line.slice(0, eq).trim() !== key) continue;
    return line
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
  }
  return null;
}

/** Reads `version` of a `[[package]]` block in a Cargo.lock. */
function cargoLockPackageVersion(text, packageName) {
  for (const block of text.split(/\[\[package\]\]/).slice(1)) {
    const name = block.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
    if (name !== packageName) continue;
    return block.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1] ?? null;
  }
  return null;
}

const EXPECTED_NAME = "tauri-plugin-mediapipe";

// ---- 1. Cargo.toml ---------------------------------------------------------
const cargoToml = read("Cargo.toml");
let version = null;
if (cargoToml !== null) {
  version = cargoPackageValue(cargoToml, "version");
  const name = cargoPackageValue(cargoToml, "name");
  if (!version) failures.push("Cargo.toml: [package] version is missing");
  if (name !== EXPECTED_NAME) {
    failures.push(`Cargo.toml: [package] name is "${name}", expected "${EXPECTED_NAME}"`);
  }
}

// ---- 2. guest-js/package.json ---------------------------------------------
const pkg = readJson("guest-js/package.json");
let npmVersion = null;
if (pkg !== null) {
  npmVersion = pkg.version ?? null;
  if (!npmVersion) failures.push("guest-js/package.json: version is missing");
  if (pkg.name !== EXPECTED_NAME) {
    failures.push(`guest-js/package.json: name is "${pkg.name}", expected "${EXPECTED_NAME}"`);
  }
}

const expected = version ?? npmVersion;
if (expected !== null) {
  const mismatches = [];
  const check = (label, actual) => {
    if (actual !== expected) mismatches.push(`${label}: ${JSON.stringify(actual)}`);
  };

  if (version !== null && npmVersion !== null && version !== npmVersion) {
    failures.push(
      `version mismatch: Cargo.toml says "${version}", guest-js/package.json says "${npmVersion}"`,
    );
  }

  // ---- 3. Lock files ------------------------------------------------------
  const guestLock = readJson("guest-js/package-lock.json");
  if (guestLock !== null) {
    check("guest-js/package-lock.json version", guestLock.version);
    check('guest-js/package-lock.json packages[""].version', guestLock.packages?.[""]?.version);
    if (guestLock.packages?.["../../guest-js"] !== undefined) {
      check(
        'guest-js/package-lock.json packages["../../guest-js"].version',
        guestLock.packages["../../guest-js"].version,
      );
    }
  }

  const exampleLock = readJson("examples/hand-demo/package-lock.json");
  if (exampleLock !== null) {
    const entry = exampleLock.packages?.["../../guest-js"];
    if (!entry) {
      failures.push(
        'examples/hand-demo/package-lock.json: packages["../../guest-js"] entry is missing (root is the hand-demo app itself)',
      );
    } else {
      check(
        'examples/hand-demo/package-lock.json packages["../../guest-js"].version',
        entry.version,
      );
    }
  }

  const exampleCargoLock = read("examples/hand-demo/src-tauri/Cargo.lock");
  if (exampleCargoLock !== null) {
    const lockVersion = cargoLockPackageVersion(exampleCargoLock, EXPECTED_NAME);
    if (lockVersion === null) {
      failures.push(
        `examples/hand-demo/src-tauri/Cargo.lock: no [[package]] entry named "${EXPECTED_NAME}"`,
      );
    } else {
      check(
        `examples/hand-demo/src-tauri/Cargo.lock [[package]] ${EXPECTED_NAME} version`,
        lockVersion,
      );
    }
  }

  if (mismatches.length) {
    failures.push(
      `version mismatch: expected "${expected}" (from Cargo.toml / guest-js/package.json):\n` +
        mismatches.map((m) => `      - ${m}`).join("\n"),
    );
  }

  // ---- 4. Documentation version strings ----------------------------------
  const docsRequiringVersion = [
    "README.md",
    "README.zh-CN.md",
    "guest-js/README.md",
    "guest-js/docs/README.zh-CN.md",
    "docs/api-stability.md",
    "docs/releasing.md",
  ];
  for (const rel of docsRequiringVersion) {
    const text = read(rel);
    if (text !== null && !text.includes(expected)) {
      failures.push(`${rel}: does not mention the current version "${expected}"`);
    }
  }

  for (const rel of [...docsRequiringVersion, "examples/hand-demo/README.md"]) {
    const text = read(rel);
    if (text === null) continue;
    // Every explicit `cargo add tauri-plugin-mediapipe --version X` must name
    // the current version (the example README may omit it entirely).
    const re = /cargo add tauri-plugin-mediapipe\s+--version\s+([^\s`)]+)/g;
    for (const m of text.matchAll(re)) {
      if (m[1] !== expected) {
        failures.push(
          `${rel}: install command names "${m[1]}", but the current version is "${expected}"`,
        );
      }
    }
  }

  const exampleReadme = read("examples/hand-demo/README.md");
  if (exampleReadme !== null && !exampleReadme.includes(expected)) {
    warnings.push(
      `examples/hand-demo/README.md does not mention the current version "${expected}"`,
    );
  }

  // docs/releasing.md historically described the GitHub Release step as
  // manual; the workflow now automates it. Guard against the stale claim.
  const releasing = read("docs/releasing.md");
  if (releasing !== null && /this step is still manual/i.test(releasing)) {
    failures.push(
      'docs/releasing.md: still claims the GitHub Release step is manual, but the workflow automates it',
    );
  }

  // ---- 5. CHANGELOG -------------------------------------------------------
  const changelog = read("CHANGELOG.md");
  if (changelog !== null) {
    const heading = `## [${expected}]`;
    if (!changelog.includes(heading)) {
      failures.push(`CHANGELOG.md: missing release heading "${heading}"`);
    }
  }
}

if (failures.length > 0) {
  console.error("release consistency check FAILED");
  for (const f of failures) console.error(`  - ${f}`);
  for (const w of warnings) console.warn(`  ! ${w}`);
  process.exit(1);
}

for (const w of warnings) console.warn(`warning: ${w}`);
console.log(`release consistency check OK: version "${expected}" is in sync everywhere`);
