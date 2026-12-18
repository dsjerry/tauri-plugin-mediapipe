/**
 * Video streams: one per task. Each animation tick processes at most the
 * latest available frame, so a slow consumer can never build a queue.
 */
import { ErrorCodes, MediaPipeError, toMediaPipeError } from "./errors.js";
import { detectVideo, getEntry, prepareStream, type Entry } from "./engine.js";
import { nextTimestamp, shouldProcessFrame } from "./lifecycle.js";
import { assertOnResult, invalidArgument, normalizeStartStreamOptions } from "./validate.js";
import type { FrameSource, ModelName, ResultFor, StartStreamOptions } from "./types.js";

export { nextTimestamp, shouldProcessFrame };

interface Handle<K extends ModelName> {
  entry: Entry;
  source: FrameSource;
  onResult: (r: ResultFor<K>) => void;
  onError?: (e: unknown) => void;
  running: boolean;
  raf: number | null;
  lastMediaTime: number;
  lastProcessedAt: number | null;
  maxFps?: number;
  signal?: AbortSignal;
  detachAbort?: () => void;
  frames: number;
}

const streams = new Map<string, Handle<ModelName>>();

/** A paused/not-yet-ready video must not be fed to `detectForVideo` again. */
export function videoHasNewFrame(readyState: number, currentTime: number, last: number): boolean {
  return readyState >= 2 && currentTime !== last;
}

export interface VideoElementLike {
  readyState: number;
  currentTime: number;
}

/**
 * `instanceof HTMLVideoElement` is only safe when the DOM global exists, and
 * cross-realm videos fail it anyway; fall back to the two fields we need.
 */
export function isVideoElementLike(source: unknown): source is VideoElementLike {
  if (typeof HTMLVideoElement !== "undefined" && source instanceof HTMLVideoElement) return true;
  return (
    typeof source === "object" &&
    source !== null &&
    typeof (source as VideoElementLike).readyState === "number" &&
    typeof (source as VideoElementLike).currentTime === "number"
  );
}

export function hasNewFrame(source: FrameSource | unknown, lastMediaTime: number): boolean {
  if (isVideoElementLike(source)) {
    return videoHasNewFrame(source.readyState, source.currentTime, lastMediaTime);
  }
  return true;
}

function fail(taskId: string, h: Handle<ModelName>, e: unknown): void {
  const err = toMediaPipeError(e);
  h.running = false;
  if (h.raf !== null) cancelAnimationFrame(h.raf);
  h.raf = null;
  h.detachAbort?.();
  h.detachAbort = undefined;
  streams.delete(taskId);
  try {
    h.onError?.(err);
  } catch {
    /* an error handler must not throw back into the RAF loop */
  }
}

function tick(taskId: string): void {
  const h = streams.get(taskId);
  if (!h || !h.running) return;
  if (h.signal?.aborted) {
    stop(taskId);
    return;
  }
  h.raf = requestAnimationFrame(() => tick(taskId));
  if (!hasNewFrame(h.source, h.lastMediaTime)) return;
  const now = performance.now();
  if (!shouldProcessFrame(now, h.lastProcessedAt, h.maxFps)) return;
  if (isVideoElementLike(h.source)) h.lastMediaTime = h.source.currentTime;

  let result: ResultFor<ModelName>;
  try {
    result = detectVideo(h.entry, h.source, now);
  } catch (e) {
    fail(taskId, h, e);
    return;
  }
  h.lastProcessedAt = now;
  h.frames++;
  try {
    h.onResult(result);
  } catch (e) {
    fail(taskId, h, new MediaPipeError(ErrorCodes.UNKNOWN, `onResult callback threw: ${String(e)}`));
  }
}

export function start<K extends ModelName>(
  taskId: string,
  source: FrameSource,
  onResult: (r: ResultFor<K>) => void,
  opts: StartStreamOptions = {},
): Promise<void> {
  let normalized: StartStreamOptions;
  try {
    assertOnResult(onResult);
    normalized = normalizeStartStreamOptions(opts);
    if (normalized.signal?.aborted) {
      throw invalidArgument("signal", "is already aborted");
    }
  } catch (e) {
    return Promise.reject(toMediaPipeError(e));
  }
  let entry: Entry;
  try {
    entry = getEntry(taskId);
  } catch (e) {
    return Promise.reject(toMediaPipeError(e));
  }
  if (entry.closed) {
    return Promise.reject(new MediaPipeError(ErrorCodes.TASK_CLOSED, `task ${taskId} was closed`));
  }
  if (streams.has(taskId)) {
    return Promise.reject(
      new MediaPipeError(ErrorCodes.STREAM_RUNNING, `task ${taskId} already has a stream; call stopStream first`),
    );
  }
  const handle: Handle<K> = {
    entry,
    source,
    onResult,
    onError: normalized.onError,
    running: true,
    raf: null,
    lastMediaTime: -1,
    lastProcessedAt: null,
    maxFps: normalized.maxFps,
    signal: normalized.signal,
    frames: 0,
  };
  streams.set(taskId, handle as Handle<ModelName>);
  const signal = normalized.signal;
  if (signal) {
    const onAbort = () => {
      stop(taskId);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    handle.detachAbort = () => signal.removeEventListener("abort", onAbort);
  }
  return prepareStream(entry).then(
    () => {
      if (signal?.aborted) {
        stop(taskId);
        throw invalidArgument("signal", "was aborted before the stream started");
      }
      if (handle.running) tick(taskId);
    },
    (e) => {
      stop(taskId);
      throw toMediaPipeError(e);
    },
  );
}

/** Returns false when no stream was running for that task. */
export function stop(taskId: string): boolean {
  const h = streams.get(taskId);
  if (!h) return false;
  h.running = false;
  if (h.raf !== null) cancelAnimationFrame(h.raf);
  h.raf = null;
  h.detachAbort?.();
  h.detachAbort = undefined;
  streams.delete(taskId);
  return true;
}

export function isRunning(taskId: string): boolean {
  return streams.has(taskId);
}

export function stopAll(): void {
  for (const id of [...streams.keys()]) stop(id);
}
