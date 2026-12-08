/**
 * Video streams: one per task. Each animation tick processes at most the
 * latest available frame, so a slow consumer can never build a queue.
 */
import { ErrorCodes, MediaPipeError, toMediaPipeError } from "./errors.js";
import { detectVideo, getEntry, prepareStream, type Entry } from "./engine.js";
import type { FrameSource, ModelName, ResultFor, StartStreamOptions } from "./types.js";

interface Handle<K extends ModelName> {
  entry: Entry;
  source: FrameSource;
  onResult: (r: ResultFor<K>) => void;
  onError?: (e: unknown) => void;
  running: boolean;
  raf: number | null;
  lastMediaTime: number;
  lastTs: number;
  frames: number;
}

const streams = new Map<string, Handle<ModelName>>();

/** A paused/not-yet-ready video must not be fed to `detectForVideo` again. */
export function videoHasNewFrame(readyState: number, currentTime: number, last: number): boolean {
  return readyState >= 2 && currentTime !== last;
}

/** MediaPipe requires strictly increasing timestamps; wall clock + 1 does that. */
export function nextTimestamp(now: number, last: number): number {
  return Math.max(now, last + 1);
}

function hasNewFrame(source: FrameSource, last: number): boolean {
  if (source instanceof HTMLVideoElement) {
    return videoHasNewFrame(source.readyState, source.currentTime, last);
  }
  return true;
}

function fail(taskId: string, h: Handle<ModelName>, e: unknown): void {
  const err = toMediaPipeError(e);
  h.running = false;
  if (h.raf !== null) cancelAnimationFrame(h.raf);
  h.raf = null;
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
  h.raf = requestAnimationFrame(() => tick(taskId));
  if (!hasNewFrame(h.source, h.lastMediaTime)) return;
  if (h.source instanceof HTMLVideoElement) h.lastMediaTime = h.source.currentTime;

  const ts = nextTimestamp(performance.now(), h.lastTs);
  let result: ResultFor<ModelName>;
  try {
    result = detectVideo(h.entry, h.source, ts);
  } catch (e) {
    fail(taskId, h, e);
    return;
  }
  h.lastTs = ts;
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
    onError: opts.onError,
    running: true,
    raf: null,
    lastMediaTime: -1,
    lastTs: 0,
    frames: 0,
  };
  streams.set(taskId, handle as Handle<ModelName>);
  return prepareStream(entry).then(
    () => {
      if (handle.running) tick(taskId);
    },
    (e) => {
      streams.delete(taskId);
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
  streams.delete(taskId);
  return true;
}

export function isRunning(taskId: string): boolean {
  return streams.has(taskId);
}

export function stopAll(): void {
  for (const id of [...streams.keys()]) stop(id);
}
