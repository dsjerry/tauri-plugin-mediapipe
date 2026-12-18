/**
 * tauri-plugin-mediapipe — public API.
 *
 * ```ts
 * import { init, ensureModel, createTask, processFrame, closeTask } from "tauri-plugin-mediapipe";
 * await init();
 * await ensureModel("hand_landmarker");
 * const task = await createTask("hand_landmarker", { numHands: 2 });
 * const result = await processFrame(task, bitmap);   // result.hands[0].landmarks → 21 points
 * await closeTask(task);
 * ```
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

import {
  closeAll,
  closeEntry,
  createEntry,
  detectOnce,
  downloadModelNow,
  ensureModelLocal,
  forgetModelBytes,
  getEntry,
  initInfo,
  initialize,
  isInitialized,
  listModelsNow,
  PROGRESS_EVENT,
  removeModelNow,
  resetEngineState,
  updateEntry,
} from "./engine.js";
import { ErrorCodes, MediaPipeError, toMediaPipeError } from "./errors.js";
import * as stream from "./stream.js";
import {
  assertImportSourcePath,
  assertModelName,
  normalizeUpdateTaskOptions,
} from "./validate.js";
import type {
  CreateTaskOptions,
  DownloadModelOptions,
  DownloadProgress,
  EnsureModelOptions,
  FrameResult,
  FrameSource,
  ImportResult,
  InitInfo,
  InitOptions,
  ModelEntry,
  ModelName,
  ModelStatus,
  RemoveModelResult,
  ResultFor,
  StartStreamOptions,
  StreamFramesOptions,
  StreamStats,
  Task,
  UpdateTaskOptions,
} from "./types.js";

export { ErrorCodes, MediaPipeError, toMediaPipeError };
export { initInfo, isInitialized };
// The error-code union is part of the public surface: without it, callers
// would have to spell out `typeof ErrorCodes[keyof typeof ErrorCodes]`.
export type { ErrorCode } from "./errors.js";
export type * from "./types.js";

function assertReady(): void {
  if (!isInitialized()) throw new MediaPipeError(ErrorCodes.NOT_INITIALIZED, "call init() first");
}

async function withProgress<T>(
  name: ModelName,
  onProgress: ((p: DownloadProgress) => void) | undefined,
  run: () => Promise<T>,
): Promise<T> {
  let unlisten: UnlistenFn | null = null;
  if (onProgress) {
    try {
      unlisten = await listen<DownloadProgress>(PROGRESS_EVENT, (ev) => {
        if (ev.payload.name === name) onProgress(ev.payload);
      });
    } catch {
      /* progress is optional; a missing event bridge must not block the download */
    }
  }
  try {
    return await run();
  } finally {
    unlisten?.();
  }
}

function mapDownloadError(e: unknown): MediaPipeError {
  const err = toMediaPipeError(e);
  if (err.code === ErrorCodes.PERMISSION_DENIED) {
    return new MediaPipeError(
      ErrorCodes.DOWNLOAD_NOT_ALLOWED,
      "model download is not permitted; add the `mediapipe:allow-download` permission or pre-place the file",
    );
  }
  return err;
}

/**
 * Must be called once before anything else. Loads the WASM runtime and
 * prepares the model cache directory. Safe to call repeatedly; a failed init
 * can be retried.
 */
export async function init(opts: InitOptions = {}): Promise<InitInfo> {
  return initialize(opts.wasmBasePath);
}

/**
 * Makes sure a model is available locally. Local copy wins; a corrupt cache is
 * removed and re-downloaded when downloads are allowed. Otherwise it downloads
 * (this repo's Releases first, official bucket second).
 */
export async function ensureModel(name: ModelName, opts: EnsureModelOptions = {}): Promise<ModelStatus> {
  assertReady();
  let localError: MediaPipeError;
  try {
    return await ensureModelLocal(name);
  } catch (e) {
    localError = toMediaPipeError(e);
  }
  if (localError.code !== ErrorCodes.MODEL_MISSING && localError.code !== ErrorCodes.MODEL_CORRUPT) {
    throw localError;
  }
  if (opts.download === false) throw localError;

  if (localError.code === ErrorCodes.MODEL_CORRUPT) {
    // Best effort: the download overwrites the file anyway, but removing first
    // also clears the verification cache and stale temp files.
    try {
      await removeModelNow(name);
    } catch {
      /* ignore; the download below is the operation the caller cares about */
    }
  }

  try {
    return await withProgress(name, opts.onProgress, () => downloadModelNow(name));
  } catch (e) {
    throw mapDownloadError(e);
  }
}

/**
 * Forces a download, replacing a cached copy. Requires the
 * `mediapipe:allow-download` permission.
 */
export async function downloadModel(name: ModelName, opts: DownloadModelOptions = {}): Promise<ModelStatus> {
  assertReady();
  try {
    return await withProgress(name, opts.onProgress, () => downloadModelNow(name, true));
  } catch (e) {
    throw mapDownloadError(e);
  }
}

/** Manifest + cache status for every model the plugin knows about. Disk only. */
export async function listModels(): Promise<ModelEntry[]> {
  assertReady();
  try {
    return await listModelsNow();
  } catch (e) {
    throw toMediaPipeError(e);
  }
}

/**
 * Deletes a cached model and returns whether a file was removed. Disk only;
 * call `ensureModel` afterwards to fetch it again.
 */
export async function removeModel(name: ModelName): Promise<RemoveModelResult> {
  assertReady();
  try {
    return await removeModelNow(name);
  } catch (e) {
    throw toMediaPipeError(e);
  }
}

/**
 * Imports a locally bundled manifest model file (`sourcePath` on disk) into the
 * cache, verifying its size and SHA256 against the manifest before writing it
 * atomically. Disk only: no network access and no `allow-download` permission
 * needed. Rejects with `MP_MODEL_CORRUPT` when the source does not match,
 * `MP_IO` when the source cannot be read, and `MP_UNKNOWN_MODEL` for unknown
 * model names. Cached bytes for `name` are forgotten on success because the
 * cached file may have been replaced.
 */
export async function importModel(name: ModelName, sourcePath: string): Promise<ImportResult> {
  try {
    assertModelName(name);
    assertImportSourcePath(sourcePath);
    assertReady();
    const result = await invoke<ImportResult>("plugin:mediapipe|import_model", {
      name,
      sourcePath,
    });
    forgetModelBytes(name);
    return result;
  } catch (e) {
    throw toMediaPipeError(e);
  }
}

/**
 * Creates a task for any manifest model (`hand_landmarker`, `gesture_recognizer`,
 * `pose_landmarker`, `face_detector`, `face_landmarker`). The model must already
 * be cached (`ensureModel` / `importModel`) unless `opts.modelBytes` supplies
 * the bytes directly (skipping the cache and `read_model` IPC). Falls back from
 * GPU to CPU delegate automatically.
 */
export async function createTask<K extends ModelName>(kind: K, opts: CreateTaskOptions = {}): Promise<Task<K>> {
  try {
    const { id, entry, warmupMs } = await createEntry(kind, opts);
    return Object.freeze({
      id,
      kind,
      delegate: entry.config.delegate,
      numHands: entry.config.numHands,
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
export async function processFrame<K extends ModelName>(
  task: Task<K> | string,
  frame: FrameSource,
): Promise<ResultFor<K>> {
  assertReady();
  const id = idOf(task);
  try {
    if (stream.isRunning(id)) {
      throw new MediaPipeError(
        ErrorCodes.STREAM_RUNNING,
        `task ${id} is streaming; call stopStream before processFrame`,
      );
    }
    return await detectOnce(getEntry(id), frame);
  } catch (e) {
    throw toMediaPipeError(e);
  }
}

/**
 * Changes hot-updatable options on a live task (`numHands`/`numPoses`/`numFaces`,
 * confidence thresholds, face landmark output switches) through MediaPipe's
 * `setOptions(partial)`. Does not reload the model and does not switch between
 * IMAGE and VIDEO mode; options are validated first (non-object/null or bad
 * values reject with `MP_INVALID_ARGUMENT`), closed tasks reject with
 * `MP_TASK_CLOSED`. Task lookup matches `processFrame`: valid options before
 * `init()` reject with `MP_NOT_INITIALIZED`, and an unknown id rejects with
 * `MP_TASK_NOT_FOUND`.
 */
export async function updateTask(task: Task | string, options: UpdateTaskOptions): Promise<void> {
  try {
    const normalized = normalizeUpdateTaskOptions(options);
    assertReady();
    await updateEntry(getEntry(idOf(task)), normalized);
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
  try {
    assertReady();
  } catch (e) {
    return Promise.reject(toMediaPipeError(e));
  }
  return stream.start(idOf(task), source, onResult, opts);
}

/** Returns false if no stream was running. */
export function stopStream(task: Task | string): boolean {
  return stream.stop(idOf(task));
}

/**
 * Pauses a running stream: RAF scheduling stops, but VIDEO mode and the
 * task-wide timestamp stay intact. Returns false when there is no stream or it
 * is already paused.
 */
export function pauseStream(task: Task | string): boolean {
  return stream.pause(idOf(task));
}

/**
 * Resumes a paused stream without calling `setOptions` again. Returns false
 * when there is no stream or it is not paused.
 */
export function resumeStream(task: Task | string): boolean {
  return stream.resume(idOf(task));
}

/**
 * Snapshot of the stream currently running for that task, or of the final
 * stats of its last stopped stream (bounded cache, cleared on the next start
 * for the same task id and on `dispose()`). Returns null when the task has
 * never streamed.
 */
export function streamStats(task: Task | string): StreamStats | null {
  return stream.stats(idOf(task));
}

/**
 * Swaps the frame source of a running stream. Resets the per-source frame
 * dedupe state while keeping task timestamps monotonic. Returns false when no
 * stream is running.
 */
export function setStreamSource(task: Task | string, source: FrameSource): boolean {
  return stream.setSource(idOf(task), source);
}

/**
 * Async iterator over processed video frames, sharing the stream registry and
 * scheduler with `startStream` (so only one stream per task may exist). The
 * stream starts on the first `next()`. Breaking out of `for await` (`return()`),
 * `signal` abort, `stopStream()` and task close end the iteration normally;
 * frame/task errors reject `next()` with the corresponding `MediaPipeError`
 * and clean up. Pre-aborted signals finish immediately without starting; an
 * uninitialized engine rejects the first `next()` with `MP_NOT_INITIALIZED`.
 */
export function streamFrames<K extends ModelName>(
  task: Task<K> | string,
  source: FrameSource,
  opts: StreamFramesOptions = {},
): AsyncIterableIterator<FrameResult<K>> {
  return stream.streamFrames<K>(idOf(task), source, opts);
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

/** Closes every task and stream and resets engine state; call on app exit. */
export async function dispose(): Promise<void> {
  stream.stopAll();
  stream.clearStats();
  await closeAll();
  // Clears fileset, initPromise, lastInit, tasks, closed ids and model bytes so
  // a later init() starts from a clean slate.
  resetEngineState();
}
