#!/usr/bin/env node
/**
 * One entry point for the MediaPipe acceptance probe — used by CI *and* by
 * humans on macOS, Linux and Windows.
 *
 *   node scripts/run-probe.mjs [options]
 *
 * What it does:
 *   1. `npm ci` in the example app (also builds guest-js through `prepare`).
 *   2. `npm run build` (tsc --noEmit && vite build) — the frontend build.
 *   3. `cargo build` for src-tauri — the Rust half of the example app.
 *   4. `MP_PROBE=1 npm run tauri dev`, capturing stdout/stderr, until the
 *      page prints a `PROBE_RESULT` line (or the hard timeout expires).
 *
 * Exit codes (stable, used by CI):
 *   0  PASS                — the page printed `PROBE_RESULT PASS`.
 *   1  FAIL                — the page printed `PROBE_RESULT FAIL`: the probe
 *                             ran, an acceptance assertion did not hold.
 *   2  HARNESS ERROR       — the probe could not be run to a verdict:
 *                             build failure, app never started, timeout, or
 *                             no `PROBE_RESULT` line at all.
 *   3  MODEL / ENGINE      — the probe ran but never reached inference: the
 *      UNAVAILABLE           model could not be obtained (missing, corrupt,
 *                             download failed) or the engine could not start.
 *                             Never reported as a pass.
 *
 * The decision is always taken from the `PROBE_RESULT` line in the captured
 * output — a missing line is a failure, never a pass.
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";

const EXIT = { PASS: 0, FAIL: 1, HARNESS: 2, NO_INFERENCE: 3 };

const scriptDir = dirname(fileURLToPath(import.meta.url));
const appDir = resolve(scriptDir, "..");
const repoRoot = resolve(appDir, "../..");

const USAGE = `Usage: node scripts/run-probe.mjs [options]

Options:
  --timeout <sec>    hard timeout for the probe run (default 900)
  --soak <sec>       stream soak seconds (default 15)
  --delegate <d>     force the MediaPipe delegate: GPU | CPU
  --profile <p>      performance profile: default | ci (see src/probe.ts)
  --models           also run the destructive model-cache round trip
  --skip-install     do not run "npm ci"
  --skip-build       do not run "npm run build" / "cargo build"
  --output <file>    capture the app output here (default probe-run.log)
  --help             this text

Environment equivalents: MP_PROBE_TIMEOUT, MP_PROBE_SOAK, MP_PROBE_DELEGATE,
MP_PROBE_PROFILE, MP_PROBE_MODELS=1, MP_PROBE_OUTPUT.

Exit codes: 0 = PASS, 1 = FAIL, 2 = harness error, 3 = model/engine unavailable.`;

function parseArgs(argv) {
  const opts = {
    timeout: Number(process.env.MP_PROBE_TIMEOUT ?? 900),
    soak: Number(process.env.MP_PROBE_SOAK ?? 15),
    delegate: process.env.MP_PROBE_DELEGATE ?? null,
    profile: process.env.MP_PROBE_PROFILE ?? null,
    models: process.env.MP_PROBE_MODELS === "1",
    install: true,
    build: true,
    output: process.env.MP_PROBE_OUTPUT ?? join(appDir, "probe-run.log"),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) fail(`missing value for ${a}`);
      return v;
    };
    switch (a) {
      case "--timeout": opts.timeout = Number(next()); break;
      case "--soak": opts.soak = Number(next()); break;
      case "--delegate": opts.delegate = next(); break;
      case "--profile": opts.profile = next(); break;
      case "--models": opts.models = true; break;
      case "--skip-install": opts.install = false; break;
      case "--skip-build": opts.build = false; break;
      case "--output": opts.output = resolve(next()); break;
      case "--help": case "-h": console.log(USAGE); process.exit(EXIT.PASS); break;
      default: fail(`unknown option: ${a}`);
    }
  }
  if (!Number.isFinite(opts.timeout) || opts.timeout <= 0) fail("--timeout must be a positive number of seconds");
  if (!Number.isFinite(opts.soak) || opts.soak <= 0) fail("--soak must be a positive number of seconds");
  if (opts.delegate && opts.delegate !== "GPU" && opts.delegate !== "CPU") {
    fail("--delegate must be GPU or CPU");
  }
  if (opts.profile && opts.profile !== "default" && opts.profile !== "ci") {
    fail("--profile must be default or ci");
  }
  opts.output = resolve(opts.output);
  return opts;
}

function fail(message) {
  console.error(`run-probe: ${message}`);
  console.error(USAGE);
  process.exit(EXIT.HARNESS);
}

function log(msg) {
  console.log(`[run-probe ${new Date().toISOString()}] ${msg}`);
}

/** Blocking sleep — used only for short, non-IO waits. */
function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function have(cmd) {
  const r = spawnSync(process.platform === "win32" ? "where" : "which", [cmd], { stdio: "ignore" });
  return r.status === 0;
}

function runStep(label, cmd, args, cwd) {
  log(`${label}: ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
  if (r.error) {
    log(`${label}: failed to start (${r.error.message})`);
    return { ok: false, reason: r.error.message };
  }
  if (r.status !== 0) {
    log(`${label}: exited with ${r.status}`);
    return { ok: false, reason: `${cmd} ${args.join(" ")} exited with ${r.status}` };
  }
  return { ok: true };
}

const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
const cargoCmd = process.platform === "win32" ? "cargo.exe" : "cargo";

/** Preflight: the toolchain has to be there, otherwise we cannot even try. */
function preflight() {
  for (const [cmd, hint] of [
    [npmCmd, "install Node.js 18+ (https://nodejs.org)"],
    [cargoCmd, "install Rust (https://rustup.rs)"],
  ]) {
    if (!have(cmd)) {
      log(`missing prerequisite: ${cmd} — ${hint}`);
      return false;
    }
  }
  if (process.platform === "linux" && !process.env.DISPLAY && !have("xvfb-run")) {
    log(
      "missing prerequisite: xvfb-run — the Linux WebView needs an X server. " +
        "Install it (Debian/Ubuntu: sudo apt-get install -y xvfb) or run with a display.",
    );
    return false;
  }
  return true;
}

/** The X/GL environment the headless Linux WebView needs. */
function linuxEnv() {
  if (process.platform !== "linux") return {};
  return {
    // WebKitGTK: no GPU compositing / no dmabuf renderer in a headless container.
    WEBKIT_DISABLE_COMPOSITING_MODE: "1",
    WEBKIT_DISABLE_DMABUF_RENDERER: "1",
    LIBGL_ALWAYS_SOFTWARE: "1",
    GDK_BACKEND: "x11",
    NO_AT_BRIDGE: "1",
  };
}

function killTree(child) {
  if (!child || child.killed) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      // The child was spawned detached, so its pid is a process-group leader.
      process.kill(-child.pid, "SIGTERM");
      setTimeout(() => {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
      }, 4000).unref();
    }
  } catch {
    /* already gone */
  }
}

/**
 * Starts `npm run tauri dev` and watches the captured output for a
 * PROBE_RESULT line. Returns the parsed verdict.
 */
async function runProbe(opts) {
  mkdirSync(dirname(opts.output), { recursive: true });
  writeFileSync(opts.output, "");
  const lines = [];
  let pending = "";
  let sawResult = false;

  const env = {
    ...process.env,
    ...linuxEnv(),
    MP_PROBE: "1",
    MP_PROBE_SOAK: String(opts.soak),
  };
  if (opts.delegate) env.MP_PROBE_DELEGATE = opts.delegate;
  if (opts.profile) env.MP_PROBE_PROFILE = opts.profile;
  else delete env.MP_PROBE_PROFILE;
  if (opts.models) env.MP_PROBE_MODELS = "1";
  else delete env.MP_PROBE_MODELS;

  let cmd = npmCmd;
  let args = ["run", "tauri", "dev"];
  if (process.platform === "linux" && !process.env.DISPLAY) {
    // No display: run the whole app inside a virtual X server (and, if
    // available, its own D-Bus session — WebKitGTK is happier with one).
    const inner = ["-a", "-s", "-screen 0 1280x1024x24", npmCmd, "run", "tauri", "dev"];
    if (have("dbus-run-session")) {
      cmd = "dbus-run-session";
      args = ["--", "xvfb-run", ...inner];
    } else {
      cmd = "xvfb-run";
      args = inner;
    }
  }

  log(`starting: ${cmd} ${args.join(" ")} (timeout ${opts.timeout}s, delegate ${opts.delegate ?? "plugin default"}, profile ${opts.profile ?? "default"})`);
  log(`capturing output to ${opts.output}`);

  const child = spawn(cmd, args, {
    cwd: appDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    shell: process.platform === "win32",
  });

  const onData = (buf) => {
    const text = buf.toString();
    try {
      appendFileSync(opts.output, text);
    } catch {
      /* the log is a convenience; never fail the probe because of it */
    }
    pending += text;
    let idx;
    while ((idx = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, idx).replace(/\r$/, "");
      pending = pending.slice(idx + 1);
      if (!line) continue;
      lines.push(line);
      if (lines.length > 20000) lines.splice(0, 10000);
      if (!sawResult && /PROBE_RESULT\s+(PASS|FAIL)/.test(line)) sawResult = true;
    }
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);

  let earlyExit = null;

  const done = new Promise((resolvePromise) => {
    const timer = setTimeout(() => finish("timeout"), opts.timeout * 1000);
    const poll = setInterval(() => {
      if (sawResult) finish("result");
    }, 100);
    function finish(how) {
      clearTimeout(timer);
      clearInterval(poll);
      resolvePromise(how);
    }
    child.on("exit", (code, signal) => {
      earlyExit = { code, signal };
      finish("exit");
    });
    child.on("error", (e) => {
      earlyExit = { code: null, signal: null, error: e.message };
      finish("error");
    });
  });

  const how = await done;
  if (how === "result") {
    // Give the sink a moment to flush the trailing REPORT lines.
    await new Promise((r) => setTimeout(r, 1500));
  }

  const timedOut = how === "timeout";
  killTree(child);
  await new Promise((r) => setTimeout(r, 500));

  return { lines, sawResult, timedOut, earlyExit };
}

const MODEL_ERROR_CODES = [
  "MP_MODEL_MISSING",
  "MP_MODEL_DOWNLOAD_FAILED",
  "MP_MODEL_CORRUPT",
  "MP_DOWNLOAD_NOT_ALLOWED",
];

function parseVerdict(lines) {
  const resultLine = lines.find((l) => /PROBE_RESULT\s+(PASS|FAIL)/.test(l)) ?? null;
  const detailLine = lines.find((l) => /PROBE_DETAIL\s+\{/.test(l)) ?? null;

  const steps = {};
  for (const line of lines) {
    const m = /REPORT:\s*(\{.*\})\s*$/.exec(line);
    if (!m) continue;
    try {
      const obj = JSON.parse(m[1]);
      if (obj && typeof obj.step === "string") steps[obj.step] = obj;
    } catch {
      /* not a step report */
    }
  }
  if (detailLine) {
    try {
      const d = JSON.parse(detailLine.slice(detailLine.indexOf("{")));
      for (const [k, v] of Object.entries(d.steps ?? {})) if (!(k in steps)) steps[k] = v;
    } catch {
      /* keep whatever we parsed from the step reports */
    }
  }

  const modelError = MODEL_ERROR_CODES.find((code) => lines.some((l) => l.includes(code))) ?? null;
  // "static" is the step that actually processes a frame: if it is missing,
  // inference never ran.
  const inferenceRan = Object.prototype.hasOwnProperty.call(steps, "static");
  const modelReady =
    modelError === null &&
    (steps.ensure_model?.status === "cached" || steps.ensure_model?.status === "downloaded");

  let result = "NO_RESULT";
  let classification = "no-result";
  let exitCode = EXIT.HARNESS;

  if (resultLine && /PROBE_RESULT\s+PASS/.test(resultLine)) {
    result = "PASS";
    classification = "pass";
    exitCode = EXIT.PASS;
  } else if (resultLine && /PROBE_RESULT\s+FAIL/.test(resultLine)) {
    result = "FAIL";
    if (modelError) {
      classification = "model-unavailable";
      exitCode = EXIT.NO_INFERENCE;
    } else if (!inferenceRan) {
      classification = "inference-not-reached";
      exitCode = EXIT.NO_INFERENCE;
    } else {
      classification = "assertion-failure";
      exitCode = EXIT.FAIL;
    }
  }

  return { result, classification, exitCode, resultLine, detailLine, steps, modelError, inferenceRan, modelReady };
}

function printSummary(opts, verdict, extra) {
  const reason = {
    "pass": "the probe printed PROBE_RESULT PASS",
    "assertion-failure": "the probe ran inference but an acceptance assertion did not hold",
    "model-unavailable": "the model could not be obtained (missing / corrupt / download failed)",
    "inference-not-reached": "the probe failed before a single frame was processed",
    "no-result": "no PROBE_RESULT line was printed — the probe never reached a verdict",
  }[verdict.classification];

  console.log("");
  console.log("──────── probe summary ────────");
  console.log(`result          : ${verdict.result}`);
  console.log(`classification  : ${verdict.classification}`);
  console.log(`reason          : ${reason}`);
  console.log(`result line     : ${verdict.resultLine ?? "(none)"}`);
  console.log(`inference ran   : ${verdict.inferenceRan}`);
  console.log(`model ready     : ${verdict.modelReady}`);
  console.log(`exit code       : ${verdict.exitCode} (${describeExit(verdict.exitCode)})`);
  console.log(`output log      : ${opts.output}`);
  console.log(`summary json    : ${opts.output}.summary.json`);
  if (extra?.reason) console.log(`harness note    : ${extra.reason}`);
  console.log("────────────────────────────────");
  console.log("");
}

function describeExit(code) {
  return {
    [EXIT.PASS]: "PASS",
    [EXIT.FAIL]: "FAIL",
    [EXIT.HARNESS]: "HARNESS ERROR",
    [EXIT.NO_INFERENCE]: "MODEL / ENGINE UNAVAILABLE",
  }[code] ?? "?";
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  log(`app dir: ${appDir}`);
  log(`platform: ${process.platform} ${os.release()}`);

  if (!preflight()) {
    printSummary(opts, {
      result: "NO_RESULT",
      classification: "no-result",
      exitCode: EXIT.HARNESS,
      resultLine: null,
      inferenceRan: false,
      modelReady: false,
    }, { reason: "a prerequisite is missing" });
    process.exit(EXIT.HARNESS);
  }

  if (opts.install) {
    const r = runStep("install", npmCmd, ["ci", "--no-audit", "--no-fund"], appDir);
    if (!r.ok) {
      printSummary(opts, {
        result: "NO_RESULT", classification: "no-result", exitCode: EXIT.HARNESS,
        resultLine: null, inferenceRan: false, modelReady: false,
      }, { reason: `npm ci failed: ${r.reason}` });
      process.exit(EXIT.HARNESS);
    }
  }

  if (opts.build) {
    const front = runStep("build frontend", npmCmd, ["run", "build"], appDir);
    if (!front.ok) {
      printSummary(opts, {
        result: "NO_RESULT", classification: "no-result", exitCode: EXIT.HARNESS,
        resultLine: null, inferenceRan: false, modelReady: false,
      }, { reason: `frontend build failed: ${front.reason}` });
      process.exit(EXIT.HARNESS);
    }
    const back = runStep("build rust", cargoCmd, ["build", "--manifest-path", "src-tauri/Cargo.toml"], appDir);
    if (!back.ok) {
      printSummary(opts, {
        result: "NO_RESULT", classification: "no-result", exitCode: EXIT.HARNESS,
        resultLine: null, inferenceRan: false, modelReady: false,
      }, { reason: `cargo build failed: ${back.reason}` });
      process.exit(EXIT.HARNESS);
    }
  }

  const run = await runProbe(opts);
  const verdict = parseVerdict(run.lines);

  let extra = null;
  if (verdict.result === "NO_RESULT") {
    if (run.timedOut) {
      extra = {
        reason:
          `timeout after ${opts.timeout}s without a PROBE_RESULT line — ` +
          "the app did not reach the probe (see the tail of the log below)",
      };
    } else if (run.earlyExit) {
      extra = {
        reason:
          `the app exited (code ${run.earlyExit.code}, signal ${run.earlyExit.signal ?? "-"}) ` +
          "before printing a PROBE_RESULT line",
      };
    } else {
      extra = { reason: "the captured output contains no PROBE_RESULT line" };
    }
    console.log("──── tail of the captured output ────");
    console.log(run.lines.slice(-60).join("\n"));
    console.log("─────────────────────────────────────");
  } else if (verdict.result === "FAIL") {
    console.log("──── tail of the captured output ────");
    console.log(run.lines.slice(-60).join("\n"));
    console.log("─────────────────────────────────────");
  }

  printSummary(opts, verdict, extra);

  const summary = {
    result: verdict.result,
    classification: verdict.classification,
    exitCode: verdict.exitCode,
    exitCodeMeaning: describeExit(verdict.exitCode),
    resultLine: verdict.resultLine,
    inferenceRan: verdict.inferenceRan,
    modelReady: verdict.modelReady,
    modelError: verdict.modelError,
    delegate: opts.delegate ?? "plugin default",
    profile: opts.profile ?? "default",
    platform: process.platform,
    soakSeconds: opts.soak,
    timeoutSeconds: opts.timeout,
    outputLog: opts.output,
    harnessNote: extra?.reason ?? null,
    steps: verdict.steps,
  };
  try {
    writeFileSync(`${opts.output}.summary.json`, JSON.stringify(summary, null, 2));
  } catch (e) {
    log(`could not write the summary json: ${e.message}`);
  }

  process.exit(verdict.exitCode);
}

main();
