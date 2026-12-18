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

import { PromiseCache } from "./cache.js";
import { ErrorCodes, MediaPipeError, toMediaPipeError } from "./errors.js";
import { createSerialQueue, nextTimestamp, rememberClosedId, type SerialQueue } from "./lifecycle.js";
import { mapGestureResult, mapHandResult } from "./map.js";
import {
  MODEL_NAMES,
  assertModelName,
  checkUnitInterval,
  normalizeCreateTaskOptions,
  normalizeDelegate,
  normalizeNumHands,
} from "./validate.js";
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
export type EntryMode = "IMAGE" | "VIDEO" | "CLOSED";

export interface Entry {
  /** Registry key; lets `closeEntry` update the maps without scanning them. */
  id: string;
  kind: ModelName;
  task: AnyTask;
  mode: EntryMode;
  delegate: Delegate;
  numHands: number;
  closed: boolean;
  /** Last VIDEO-mode timestamp handed to MediaPipe; task-wide so restarts stay monotonic. */
  lastTs: number;
  /** Serializes mode switches, inference setup and close for this task. */
  queue: SerialQueue;
  closePromise: Promise<void> | null;
}

const tasks = new Map<string, Entry>();
const closedIds = new Set<string>();

/** Per-model byte cache: one shared IPC read per model per process, including
 * concurrent callers. Disable per task via `cacheModelBytes: false`. */
const modelBytesCache = new PromiseCache<ModelName, Uint8Array>();

let fileset: Fileset | null = null;
let initPromise: Promise<InitInfo> | null = null;
let lastInit: InitInfo = { version: "", modelsDir: "", cached: [], models: [] };
/** Bumped by `resetEngineState()` so an in-flight init cannot repopulate a disposed engine. */
let generation = 0;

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
export function initialize(wasmBasePath?: string): Promise<InitInfo> {
  if (initPromise) return initPromise;
  const gen = generation;
  const body = (async (): Promise<InitInfo> => {
    let info: InitInfo;
    try {
      info = await invoke<InitInfo>("plugin:mediapipe|init");
    } catch (e) {
      const err = toMediaPipeError(e);
      // A plain IPC failure is an init failure; permission errors keep their code.
      throw err.code === ErrorCodes.UNKNOWN
        ? new MediaPipeError(ErrorCodes.INIT_FAILED, err.message, e)
        : err;
    }
    if (gen !== generation) {
      throw new MediaPipeError(ErrorCodes.INIT_FAILED, "init() was superseded by dispose()");
    }
    let resolved: Fileset;
    try {
      resolved = await resolveFileset(wasmBasePath);
    } catch (e) {
      throw new MediaPipeError(ErrorCodes.INIT_FAILED, toMediaPipeError(e).message, e);
    }
    if (gen !== generation) {
      throw new MediaPipeError(ErrorCodes.INIT_FAILED, "init() was superseded by dispose()");
    }
    fileset = resolved;
    lastInit = info;
    return info;
  })();
  const tracked = body.catch((e) => {
    // Do not poison every later call with the first failure.
    if (initPromise === tracked) initPromise = null;
    throw e instanceof MediaPipeError ? e : toMediaPipeError(e);
  });
  initPromise = tracked;
  return tracked;
}

/** The payload of the last successful `init()`. */
export function initInfo(): InitInfo {
  return lastInit;
}

/**
 * Full engine reset for `dispose()`: clears registry, closed-id history, model
 * bytes and init state so a later `init()` starts fresh.
 */
export function resetEngineState(): void {
  generation++;
  tasks.clear();
  closedIds.clear();
  modelBytesCache.clear();
  fileset = null;
  initPromise = null;
  lastInit = { version: "", modelsDir: "", cached: [], models: [] };
}

export async function ensureModelLocal(name: ModelName): Promise<ModelStatus> {
  assertModelName(name);
  return invoke<ModelStatus>("plugin:mediapipe|ensure_model", { name });
}

export async function downloadModelNow(name: ModelName, force = false): Promise<ModelStatus> {
  assertModelName(name);
  const status = await invoke<ModelStatus>("plugin:mediapipe|download_model", { name, force });
  // Cached bytes may predate the fresh download on disk.
  forgetModelBytes(name);
  return status;
}

export function listModelsNow(): Promise<ModelEntry[]> {
  return invoke<ModelEntry[]>("plugin:mediapipe|list_models");
}

export async function removeModelNow(name: ModelName): Promise<RemoveModelResult> {
  assertModelName(name);
  const result = await invoke<RemoveModelResult>("plugin:mediapipe|remove_model", { name });
  forgetModelBytes(name);
  return result;
}

export async function readModelBytes(name: ModelName): Promise<Uint8Array> {
  assertModelName(name);
  const buf = await invoke<ArrayBuffer>("plugin:mediapipe|read_model", { name });
  return new Uint8Array(buf);
}

async function cachedModelBytes(name: ModelName, useCache: boolean): Promise<Uint8Array> {
  if (!useCache) return readModelBytes(name);
  return modelBytesCache.load(name, () => readModelBytes(name));
}

export function getEntry(taskId: string): Entry {
  const entry = tasks.get(taskId);
  if (!entry) {
    const closed = closedIds.has(taskId);
    throw new MediaPipeError(
      closed ? ErrorCodes.TASK_CLOSED : ErrorCodes.TASK_NOT_FOUND,
      `task ${taskId} ${closed ? "was closed" : "does not exist"}`,
    );
  }
  return entry;
}

function closedError(): MediaPipeError {
  return new MediaPipeError(ErrorCodes.TASK_CLOSED, "task was closed");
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

export async function createEntry<K extends ModelName>(
  kind: K,
  opts: CreateTaskOptions,
): Promise<{ id: string; entry: Entry; warmupMs: number }> {
  assertModelName(kind);
  const options = normalizeCreateTaskOptions(opts);
  const numHands = normalizeNumHands(options.numHands, kind);
  const requested = normalizeDelegate(options.delegate);
  checkUnitInterval("minHandDetectionConfidence", options.minHandDetectionConfidence);
  checkUnitInterval("minHandPresenceConfidence", options.minHandPresenceConfidence);
  checkUnitInterval("minTrackingConfidence", options.minTrackingConfidence);
  assertInitialized();

  let bytes: Uint8Array;
  try {
    bytes = await cachedModelBytes(kind, options.cacheModelBytes !== false);
  } catch (e) {
    throw toMediaPipeError(e);
  }

  let delegate = requested;
  let task: AnyTask;
  try {
    task = await build(kind, bytes, delegate, numHands, options);
  } catch (e) {
    const first = toMediaPipeError(e);
    if (delegate === "GPU") {
      delegate = "CPU";
      try {
        task = await build(kind, bytes, delegate, numHands, options);
      } catch (e2) {
        const second = toMediaPipeError(e2);
        throw new MediaPipeError(
          ErrorCodes.ENGINE_INIT_FAILED,
          `GPU delegate failed: ${first.message}; CPU fallback failed: ${second.message}`,
          e2,
        );
      }
    } else {
      throw new MediaPipeError(ErrorCodes.ENGINE_INIT_FAILED, first.message, e);
    }
  }

  let warmupMs = 0;
  if (options.warmup !== false) {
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
  const entry: Entry = {
    id,
    kind,
    task,
    mode: "IMAGE",
    delegate,
    numHands,
    closed: false,
    lastTs: 0,
    queue: createSerialQueue(),
    closePromise: null,
  };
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
  switch (kind) {
    case "hand_landmarker":
      return HandLandmarker.createFromOptions(fileset!, common as HandLandmarkerOptions);
    case "gesture_recognizer":
      return GestureRecognizer.createFromOptions(fileset!, common as GestureRecognizerOptions);
    default:
      throw new MediaPipeError(
        ErrorCodes.UNKNOWN_MODEL,
        `unknown model '${String(kind as unknown)}'; known: ${MODEL_NAMES.join(", ")}`,
      );
  }
}

async function setMode(entry: Entry, mode: "IMAGE" | "VIDEO"): Promise<void> {
  if (entry.closed) throw closedError();
  if (entry.mode === mode) return;
  await entry.queue.run(async () => {
    if (entry.closed) throw closedError();
    if (entry.mode === mode) return;
    await entry.task.setOptions({ runningMode: mode } as HandLandmarkerOptions);
    // closeEntry() may have run while setOptions() was in flight.
    if (entry.closed) throw closedError();
    entry.mode = mode;
  });
}

function runDetect<K extends ModelName>(entry: Entry, frame: FrameSource): ResultFor<K> {
  if (entry.kind === "hand_landmarker") {
    return mapHandResult((entry.task as HandLandmarker).detect(frame)) as ResultFor<K>;
  }
  return mapGestureResult((entry.task as GestureRecognizer).recognize(frame)) as ResultFor<K>;
}

/** Single frame, IMAGE mode. */
export async function detectOnce<K extends ModelName>(entry: Entry, frame: FrameSource): Promise<ResultFor<K>> {
  if (entry.closed) throw closedError();
  // Already in IMAGE mode: run synchronously, without an extra microtask window
  // in which closeEntry() could slip in.
  if (entry.mode === "IMAGE") {
    return runDetect<K>(entry, frame);
  }
  return entry.queue.run(async () => {
    if (entry.closed) throw closedError();
    if (entry.mode !== "IMAGE") {
      await entry.task.setOptions({ runningMode: "IMAGE" } as HandLandmarkerOptions);
      if (entry.closed) throw closedError();
      entry.mode = "IMAGE";
    }
    if (entry.closed) throw closedError();
    return runDetect<K>(entry, frame);
  });
}

/**
 * One frame of a stream, VIDEO mode. `nowMs` is normalized against the
 * task-wide timestamp so stop/start on the same task never goes backwards.
 */
export function detectVideo<K extends ModelName>(
  entry: Entry,
  frame: FrameSource,
  nowMs: number,
): ResultFor<K> {
  if (entry.closed || entry.mode === "CLOSED") throw closedError();
  if (entry.mode !== "VIDEO") {
    throw new MediaPipeError(
      ErrorCodes.STREAM_NOT_RUNNING,
      "switch to VIDEO mode via setMode before detectForVideo",
    );
  }
  const ts = nextTimestamp(nowMs, entry.lastTs);
  entry.lastTs = ts;
  if (entry.kind === "hand_landmarker") {
    return mapHandResult((entry.task as HandLandmarker).detectForVideo(frame, ts)) as ResultFor<K>;
  }
  return mapGestureResult((entry.task as GestureRecognizer).recognizeForVideo(frame, ts)) as ResultFor<K>;
}

export async function prepareStream(entry: Entry): Promise<void> {
  await setMode(entry, "VIDEO");
}

export function closeEntry(entry: Entry): Promise<void> {
  if (entry.closePromise) return entry.closePromise;
  entry.closed = true;
  entry.mode = "CLOSED";
  if (tasks.get(entry.id) === entry) tasks.delete(entry.id);
  if (entry.id) rememberClosedId(closedIds, entry.id);
  const closing = entry.queue.run(async () => {
    try {
      entry.task.close();
    } catch {
      /* already closed */
    }
  });
  entry.closePromise = closing;
  return closing;
}

export async function closeAll(): Promise<void> {
  for (const entry of [...tasks.values()]) await closeEntry(entry);
}

