/**
 * tauri-plugin-mediapipe — public API.
 *
 * ```ts
 * import { init, ensureModel, createTask, processFrame, closeTask } from "tauri-plugin-mediapipe";
 * await init();
 * await ensureModel("hand_landmarker");
 * const task = await createTask("hand_landmarker", { numHands: 2 });
 * const result = await processFrame(task.id, bitmap);   // result.hands[0].landmarks → 21 points
 * await closeTask(task.id);
 * ```
 */
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

import {
  closeAll,
  closeEntry,
  createEntry,
  detectOnce,
  ensureModelLocal,
  getEntry,
  initialize,
  isInitialized,
  downloadModel,
  PROGRESS_EVENT,
} from "./engine.js";
import { ErrorCodes, MediaPipeError, toMediaPipeError } from "./errors.js";
import * as stream from "./stream.js";
import type {
  CreateTaskOptions,
  EnsureModelOptions,
  FrameSource,
  InitOptions,
  ModelName,
  ModelStatus,
  ResultFor,
  StartStreamOptions,
  Task,
} from "./types.js";

export { ErrorCodes, MediaPipeError, toMediaPipeError };
export type * from "./types.js";

export interface InitInfo {
  version: string;
  modelsDir: string;
  cached: ModelName[];
}

/**
 * Must be called once before anything else. Loads the WASM runtime and
 * prepares the model cache directory. Safe to call repeatedly.
 */
export async function init(opts: InitOptions = {}): Promise<InitInfo> {
  return initialize(opts.wasmBasePath);
}

/**
 * Makes sure a model is available locally. Local copy wins; otherwise it
 * downloads (this repo's Releases first, official bucket second) when allowed.
 */
export async function ensureModel(name: ModelName, opts: EnsureModelOptions = {}): Promise<ModelStatus> {
  if (!isInitialized()) throw new MediaPipeError(ErrorCodes.NOT_INITIALIZED, "call init() first");
  try {
    return await ensureModelLocal(name);
  } catch (e) {
    const err = toMediaPipeError(e);
    if (err.code !== ErrorCodes.MODEL_MISSING || opts.download === false) throw err;
  }

  let unlisten: UnlistenFn | null = null;
  if (opts.onProgress) {
    unlisten = await listen<{ name: ModelName; received: number; total: number }>(PROGRESS_EVENT, (ev) => {
      if (ev.payload.name === name) opts.onProgress!(ev.payload);
    });
  }
  try {
    return await downloadModel(name);
  } catch (e) {
    const err = toMediaPipeError(e);
    if (err.code === ErrorCodes.PERMISSION_DENIED) {
      throw new MediaPipeError(
        ErrorCodes.DOWNLOAD_NOT_ALLOWED,
        "model is not cached and download is not permitted; add the `mediapipe:allow-download` permission or pre-place the file",
      );
    }
    throw err;
  } finally {
    unlisten?.();
  }
}

/**
 * Creates a hand-landmarker or gesture-recognizer task. The model must already
 * be cached (`ensureModel`). Falls back from GPU to CPU delegate automatically.
 */
export async function createTask<K extends ModelName>(kind: K, opts: CreateTaskOptions = {}): Promise<Task<K>> {
  try {
    const { id, entry, warmupMs } = await createEntry(kind, opts);
    return Object.freeze({
      id,
      kind,
      delegate: entry.delegate,
      warmupMs,
      get closed() {
        return entry.closed;
      },
    }) as Task<K>;
  } catch (e) {
    throw toMediaPipeError(e);
  }
}

function idOf(task: string | Task): string {
  return typeof task === "string" ? task : task.id;
}

/** Runs one frame in IMAGE mode. Pass the `Task` (not just its id) to get the typed result. */
export async function processFrame<K extends ModelName>(task: Task<K> | string, frame: FrameSource): Promise<ResultFor<K>> {
  try {
    return await detectOnce(getEntry(idOf(task)), frame);
  } catch (e) {
    throw toMediaPipeError(e);
  }
}

/**
 * Processes a `<video>`/canvas frame-by-frame on the animation loop. Only the
 * latest frame is ever processed; nothing is queued. Resolves once the task
 * is in VIDEO mode and the loop has started.
 */
export function startStream<K extends ModelName>(
  task: Task<K> | string,
  source: FrameSource,
  onResult: (result: ResultFor<K>) => void,
  opts: StartStreamOptions = {},
): Promise<void> {
  return stream.start(idOf(task), source, onResult, opts);
}

/** Returns false if no stream was running. */
export function stopStream(task: Task | string): boolean {
  return stream.stop(idOf(task));
}

/** Frees the task. Any later call with the same id rejects with `MP_TASK_CLOSED`. */
export async function closeTask(task: Task | string): Promise<void> {
  try {
    stream.stop(idOf(task));
    await closeEntry(getEntry(idOf(task)));
  } catch (e) {
    throw toMediaPipeError(e);
  }
}

/** Closes every task and stream; call on app exit. */
export async function dispose(): Promise<void> {
  stream.stopAll();
  await closeAll();
}
