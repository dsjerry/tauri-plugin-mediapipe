/**
 * Task registry. All MediaPipe objects live here; the public API only hands out
 * `Task` handles. Everything runs inside the WebView — no IPC on the per-frame
 * path.
 */
import { invoke } from "@tauri-apps/api/core";

import { getAdapter, type AnyTask, type NormalizedTaskConfig } from "./adapters.js";
import { PromiseCache } from "./cache.js";
import { ErrorCodes, MediaPipeError, toMediaPipeError } from "./errors.js";
import { createSerialQueue, nextTimestamp, rememberClosedId, type SerialQueue } from "./lifecycle.js";
import { assertModelName, normalizeCreateTaskOptions, normalizeUpdateTaskOptions } from "./validate.js";
import { resolveFileset, type Fileset } from "./wasm.js";
import type {
  CreateTaskOptions,
  FrameSource,
  InitInfo,
  ModelEntry,
  ModelName,
  ModelStatus,
  RemoveModelResult,
  ResultFor,
  UpdateTaskOptions,
} from "./types.js";

export type { AnyTask } from "./adapters.js";
export type EntryMode = "IMAGE" | "VIDEO" | "CLOSED";

export interface Entry {
  /** Registry key; lets `closeEntry` update the maps without scanning them. */
  id: string;
  kind: ModelName;
  task: AnyTask;
  mode: EntryMode;
  /** Normalized task-level options (num*, thresholds, switches and the final delegate). */
  config: NormalizedTaskConfig;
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
  const adapter = getAdapter(kind);
  let config = adapter.normalizeOptions(options);
  assertInitialized();

  let bytes: Uint8Array;
  if (options.modelBytes !== undefined) {
    // Caller-supplied bytes bypass the disk cache, read_model IPC and the
    // in-memory model-byte cache; cacheModelBytes is ignored for this task.
    bytes = options.modelBytes;
  } else {
    try {
      bytes = await cachedModelBytes(kind, options.cacheModelBytes !== false);
    } catch (e) {
      throw toMediaPipeError(e);
    }
  }

  let task: AnyTask;
  try {
    task = await adapter.create(fileset!, adapter.createOptions(bytes, config));
  } catch (e) {
    const first = toMediaPipeError(e);
    if (config.delegate === "GPU") {
      config = { ...config, delegate: "CPU" };
      try {
        task = await adapter.create(fileset!, adapter.createOptions(bytes, config));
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
      adapter.warmup(task, warmupFrame());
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
    config,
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

async function setMode(entry: Entry, mode: "IMAGE" | "VIDEO"): Promise<void> {
  if (entry.closed) throw closedError();
  if (entry.mode === mode) return;
  await entry.queue.run(async () => {
    if (entry.closed) throw closedError();
    if (entry.mode === mode) return;
    await getAdapter(entry.kind).setRunningMode(entry.task, mode);
    // closeEntry() may have run while setOptions() was in flight.
    if (entry.closed) throw closedError();
    entry.mode = mode;
  });
}

function runDetect<K extends ModelName>(entry: Entry, frame: FrameSource): ResultFor<K> {
  return getAdapter(entry.kind).detectImage(entry.task, frame) as ResultFor<K>;
}

/** True while a queued/running mutation (updateTask/setMode/close) holds the entry. */
function entryBusy(entry: Entry): boolean {
  return entry.queue?.busy === true;
}

/** Single frame, IMAGE mode. */
export async function detectOnce<K extends ModelName>(entry: Entry, frame: FrameSource): Promise<ResultFor<K>> {
  if (entry.closed) throw closedError();
  // Already in IMAGE mode with an idle queue: run synchronously, without an
  // extra microtask window in which closeEntry() could slip in. A queued or
  // running mutation (e.g. updateTask awaiting setOptions) must drain first.
  if (entry.mode === "IMAGE" && !entryBusy(entry)) {
    return runDetect<K>(entry, frame);
  }
  return entry.queue.run(async () => {
    if (entry.closed) throw closedError();
    if (entry.mode !== "IMAGE") {
      await getAdapter(entry.kind).setRunningMode(entry.task, "IMAGE");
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
  return getAdapter(entry.kind).detectVideo(entry.task, frame, ts) as ResultFor<K>;
}

/**
 * Applies a live option update through the task's serial queue. Options are
 * validated before MediaPipe is called; only the supplied keys are passed to
 * `task.setOptions()` (no `baseOptions`/`modelAssetBuffer`, no `runningMode`
 * change), so the model is not reloaded and IMAGE/VIDEO mode is preserved.
 * `Entry.config` is merged only after `setOptions()` succeeds; a failure
 * leaves the config untouched and surfaces as a normalized `MediaPipeError`.
 * A task closed before, during or after the await rejects with
 * `MP_TASK_CLOSED`.
 */
export async function updateEntry(entry: Entry, update: UpdateTaskOptions): Promise<void> {
  if (isEntryClosed(entry)) throw closedError();
  const normalized = normalizeUpdateTaskOptions(update);
  await entry.queue.run(async () => {
    if (isEntryClosed(entry)) throw closedError();
    const mapped = getAdapter(entry.kind).updateOptions(normalized);
    if (Object.keys(mapped.options).length === 0) return;
    try {
      await (entry.task as unknown as { setOptions(options: Record<string, unknown>): Promise<void> }).setOptions(
        mapped.options,
      );
    } catch (e) {
      throw toMediaPipeError(e);
    }
    if (isEntryClosed(entry)) throw closedError();
    entry.config = { ...entry.config, ...mapped.config };
  });
}

function isEntryClosed(entry: Entry): boolean {
  return entry.closed || (entry.mode as EntryMode) === "CLOSED";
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

