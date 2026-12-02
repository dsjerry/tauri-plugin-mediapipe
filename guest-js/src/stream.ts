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

function hasNewFrame(source: FrameSource, last: number): boolean {
  if (source instanceof HTMLVideoElement) {
    if (source.readyState < 2) return false;
    return source.currentTime !== last;
  }
  return true;
}

function tick(taskId: string): void {
  const h = streams.get(taskId);
  if (!h || !h.running) return;
  h.raf = requestAnimationFrame(() => tick(taskId));
  if (!hasNewFrame(h.source, h.lastMediaTime)) return;
  if (h.source instanceof HTMLVideoElement) h.lastMediaTime = h.source.currentTime;

  // MediaPipe requires strictly increasing timestamps; wall clock + 1 does that.
  const ts = Math.max(performance.now(), h.lastTs + 1);
  try {
    const r = detectVideo(h.entry, h.source, ts);
    h.lastTs = ts;
    h.frames++;
    h.onResult(r);
  } catch (e) {
    const err = toMediaPipeError(e);
    h.running = false;
    if (h.raf !== null) cancelAnimationFrame(h.raf);
    streams.delete(taskId);
    h.onError?.(err);
  }
}

export function start<K extends ModelName>(
  taskId: string,
  source: FrameSource,
  onResult: (r: ResultFor<K>) => void,
  opts: StartStreamOptions = {},
): Promise<void> {
  const entry = getEntry(taskId);
  if (streams.has(taskId)) {
    return Promise.reject(
      new MediaPipeError(ErrorCodes.STREAM_NOT_RUNNING, `task ${taskId} already has a stream; call stopStream first`),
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
    () => tick(taskId),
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
  streams.delete(taskId);
  return true;
}

export function isRunning(taskId: string): boolean {
  return streams.has(taskId);
}

export function stopAll(): void {
  for (const id of [...streams.keys()]) stop(id);
}
