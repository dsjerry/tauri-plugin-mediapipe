/**
 * Task registry. All MediaPipe objects live here; the public API only hands out
 * `Task` handles. Everything runs inside the WebView — no IPC on the per-frame
 * path.
 */
import { invoke } from "@tauri-apps/api/core";
import {
  GestureRecognizer,
  HandLandmarker,
  type GestureRecognizerOptions,
  type HandLandmarkerOptions,
} from "@mediapipe/tasks-vision";

import { ErrorCodes, MediaPipeError, toMediaPipeError } from "./errors.js";
import { mapGestureResult, mapHandResult } from "./map.js";
import { resolveFileset, type Fileset } from "./wasm.js";
import type {
  CreateTaskOptions,
  Delegate,
  FrameSource,
  InitInfo,
  ModelEntry,
  ModelName,
  ModelStatus,
  RemoveModelResult,
  ResultFor,
} from "./types.js";

type AnyTask = HandLandmarker | GestureRecognizer;

export interface Entry {
  kind: ModelName;
  task: AnyTask;
  mode: "IMAGE" | "VIDEO";
  delegate: Delegate;
  numHands: number;
  closed: boolean;
}

const tasks = new Map<string, Entry>();
const closedIds = new Set<string>();

/** Per-model byte cache: one IPC read per model per process. Trades ~8 MB of
 * memory for zero IPC on later tasks; disable per task via `cacheModelBytes`. */
const modelBytesCache = new Map<ModelName, Uint8Array>();

let fileset: Fileset | null = null;
let initPromise: Promise<InitInfo> | null = null;
let lastInit: InitInfo = { version: "", modelsDir: "", cached: [], models: [] };

export const PROGRESS_EVENT = "mediapipe://model-progress";

export function isInitialized(): boolean {
  return fileset !== null;
}

export function assertInitialized(): void {
  if (!fileset) throw new MediaPipeError(ErrorCodes.NOT_INITIALIZED, "call init() before using the plugin");
}

/** Drops cached model bytes, e.g. after the file was replaced or removed. */
export function forgetModelBytes(name?: ModelName): void {
  if (name) modelBytesCache.delete(name);
  else modelBytesCache.clear();
}

/**
 * Loads the WASM runtime and asks Rust for the cache directory. The returned
 * promise is reset on failure so a later `init()` can retry instead of seeing a
 * permanently rejected promise.
 */
export async function initialize(wasmBasePath?: string): Promise<InitInfo> {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    let info: InitInfo;
    try {
      info = await invoke<InitInfo>("plugin:mediapipe|init");
    } catch (e) {
      const err = toMediaPipeError(e);
      // A plain IPC failure is an init failure; permission errors keep their code.
      throw err.code === ErrorCodes.UNKNOWN
        ? new MediaPipeError(ErrorCodes.INIT_FAILED, err.message)
        : err;
    }
    try {
      fileset = await resolveFileset(wasmBasePath);
    } catch (e) {
      throw new MediaPipeError(ErrorCodes.INIT_FAILED, toMediaPipeError(e).message);
    }
    lastInit = info;
    return info;
  })().catch((e) => {
    // Do not poison every later call with the first failure.
    initPromise = null;
    throw e instanceof MediaPipeError ? e : toMediaPipeError(e);
  });
  return initPromise;
}

/** The payload of the last successful `init()`. */
export function initInfo(): InitInfo {
  return lastInit;
}

export function ensureModelLocal(name: ModelName): Promise<ModelStatus> {
  return invoke<ModelStatus>("plugin:mediapipe|ensure_model", { name });
}

export function downloadModelNow(name: ModelName, force = false): Promise<ModelStatus> {
  return invoke<ModelStatus>("plugin:mediapipe|download_model", { name, force }).then((status) => {
    // Cached bytes may predate the fresh download on disk.
    forgetModelBytes(name);
    return status;
  });
}

export function listModelsNow(): Promise<ModelEntry[]> {
  return invoke<ModelEntry[]>("plugin:mediapipe|list_models");
}

export function removeModelNow(name: ModelName): Promise<RemoveModelResult> {
  return invoke<RemoveModelResult>("plugin:mediapipe|remove_model", { name }).then((result) => {
    forgetModelBytes(name);
    return result;
  });
}

export async function readModelBytes(name: ModelName): Promise<Uint8Array> {
  const buf = await invoke<ArrayBuffer>("plugin:mediapipe|read_model", { name });
  return new Uint8Array(buf);
}

async function cachedModelBytes(name: ModelName, useCache: boolean): Promise<Uint8Array> {
  const hit = useCache ? modelBytesCache.get(name) : undefined;
  if (hit) return hit;
  const bytes = await readModelBytes(name);
  if (useCache) modelBytesCache.set(name, bytes);
  return bytes;
}

export function getEntry(taskId: string): Entry {
  const entry = tasks.get(taskId);
  if (!entry) {
    throw new MediaPipeError(
      closedIds.has(taskId) ? ErrorCodes.TASK_CLOSED : ErrorCodes.TASK_NOT_FOUND,
      `task ${taskId} ${closedIds.has(taskId) ? "was closed" : "does not exist"}`,
    );
  }
  return entry;
}

function warmupFrame(): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#808080";
  ctx.fillRect(0, 0, 64, 64);
  return c;
}

function invalid(name: string, message: string): MediaPipeError {
  return new MediaPipeError(ErrorCodes.INVALID_ARGUMENT, `${name} ${message}`);
}

function checkUnitInterval(name: string, value: number | undefined): void {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw invalid(name, "must be a number between 0 and 1");
  }
}

function normalizeNumHands(value: number | undefined, kind: ModelName): number {
  if (value === undefined) return kind === "gesture_recognizer" ? 1 : 2;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw invalid("numHands", "must be a positive integer");
  }
  return value;
}

function normalizeDelegate(value: Delegate | undefined): Delegate {
  if (value === undefined) return "GPU";
  if (value !== "GPU" && value !== "CPU") throw invalid("delegate", 'must be "GPU" or "CPU"');
  return value;
}

export async function createEntry<K extends ModelName>(
  kind: K,
  opts: CreateTaskOptions,
): Promise<{ id: string; entry: Entry; warmupMs: number }> {
  assertInitialized();
  const numHands = normalizeNumHands(opts.numHands, kind);
  const requested = normalizeDelegate(opts.delegate);
  checkUnitInterval("minHandDetectionConfidence", opts.minHandDetectionConfidence);
  checkUnitInterval("minHandPresenceConfidence", opts.minHandPresenceConfidence);
  checkUnitInterval("minTrackingConfidence", opts.minTrackingConfidence);

  let bytes: Uint8Array;
  try {
    bytes = await cachedModelBytes(kind, opts.cacheModelBytes !== false);
  } catch (e) {
    throw toMediaPipeError(e);
  }

  let delegate = requested;
  let task: AnyTask;
  try {
    task = await build(kind, bytes, delegate, numHands, opts);
  } catch (e) {
    if (delegate === "GPU") {
      delegate = "CPU";
      try {
        task = await build(kind, bytes, delegate, numHands, opts);
      } catch (e2) {
        throw new MediaPipeError(ErrorCodes.ENGINE_INIT_FAILED, toMediaPipeError(e2).message);
      }
    } else {
      throw new MediaPipeError(ErrorCodes.ENGINE_INIT_FAILED, toMediaPipeError(e).message);
    }
  }

  let warmupMs = 0;
  if (opts.warmup !== false) {
    const t0 = performance.now();
    try {
      const frame = warmupFrame();
      if (kind === "hand_landmarker") (task as HandLandmarker).detect(frame);
      else (task as GestureRecognizer).recognize(frame);
    } catch {
      /* warm-up is best effort */
    }
    warmupMs = Math.round(performance.now() - t0);
  }

  const id = `${kind}-${newTaskId()}`;
  const entry: Entry = { kind, task, mode: "IMAGE", delegate, numHands, closed: false };
  tasks.set(id, entry);
  return { id, entry, warmupMs };
}

function newTaskId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  return uuid ?? Math.random().toString(36).slice(2, 10);
}

async function build(
  kind: ModelName,
  bytes: Uint8Array,
  delegate: Delegate,
  numHands: number,
  opts: CreateTaskOptions,
): Promise<AnyTask> {
  const baseOptions = { modelAssetBuffer: bytes, delegate };
  const common = {
    baseOptions,
    runningMode: "IMAGE" as const,
    numHands,
    ...(opts.minHandDetectionConfidence !== undefined && {
      minHandDetectionConfidence: opts.minHandDetectionConfidence,
    }),
    ...(opts.minHandPresenceConfidence !== undefined && {
      minHandPresenceConfidence: opts.minHandPresenceConfidence,
    }),
    ...(opts.minTrackingConfidence !== undefined && {
      minTrackingConfidence: opts.minTrackingConfidence,
    }),
  };
  if (kind === "hand_landmarker") {
    return HandLandmarker.createFromOptions(fileset!, common as HandLandmarkerOptions);
  }
  return GestureRecognizer.createFromOptions(fileset!, common as GestureRecognizerOptions);
}

async function setMode(entry: Entry, mode: "IMAGE" | "VIDEO"): Promise<void> {
  if (entry.closed) {
    throw new MediaPipeError(ErrorCodes.TASK_CLOSED, "task was closed");
  }
  if (entry.mode === mode) return;
  await entry.task.setOptions({ runningMode: mode } as HandLandmarkerOptions);
  entry.mode = mode;
}

/** Single frame, IMAGE mode. */
export async function detectOnce<K extends ModelName>(entry: Entry, frame: FrameSource): Promise<ResultFor<K>> {
  await setMode(entry, "IMAGE");
  if (entry.kind === "hand_landmarker") {
    return mapHandResult((entry.task as HandLandmarker).detect(frame)) as ResultFor<K>;
  }
  return mapGestureResult((entry.task as GestureRecognizer).recognize(frame)) as ResultFor<K>;
}

/** One frame of a stream, VIDEO mode. `timestampMs` must increase monotonically. */
export function detectVideo<K extends ModelName>(
  entry: Entry,
  frame: FrameSource,
  timestampMs: number,
): ResultFor<K> {
  if (entry.mode !== "VIDEO") {
    throw new MediaPipeError(
      ErrorCodes.STREAM_NOT_RUNNING,
      "switch to VIDEO mode via setMode before detectForVideo",
    );
  }
  if (entry.kind === "hand_landmarker") {
    return mapHandResult((entry.task as HandLandmarker).detectForVideo(frame, timestampMs)) as ResultFor<K>;
  }
  return mapGestureResult((entry.task as GestureRecognizer).recognizeForVideo(frame, timestampMs)) as ResultFor<K>;
}

export async function prepareStream(entry: Entry): Promise<void> {
  await setMode(entry, "VIDEO");
}

export async function closeEntry(entry: Entry): Promise<void> {
  entry.closed = true;
  const id = [...tasks.entries()].find(([, e]) => e === entry)?.[0];
  if (id) {
    tasks.delete(id);
    closedIds.add(id);
  }
  try {
    entry.task.close();
  } catch {
    /* already closed */
  }
}

export async function closeAll(): Promise<void> {
  for (const entry of [...tasks.values()]) await closeEntry(entry);
}
