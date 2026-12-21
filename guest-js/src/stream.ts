/**
 * Video streams: one per task. Each animation tick processes at most the
 * latest available frame, so a slow callback consumer can never build a queue.
 * `streamFrames()` shares the same registry and scheduler, delivering results
 * through an async iterator instead of a callback.
 */
import { ErrorCodes, MediaPipeError, toMediaPipeError } from "./errors.js";
import {
  assertInitialized,
  detectVideo,
  getEntry,
  prepareStream,
  type Entry,
} from "./engine.js";
import { nextTimestamp, shouldProcessFrame } from "./lifecycle.js";
import {
  assertOnResult,
  invalidArgument,
  normalizeStartStreamOptions,
  normalizeStreamFramesOptions,
} from "./validate.js";
import type {
  FrameResult,
  FrameSource,
  ModelName,
  ResultFor,
  StartStreamOptions,
  StreamFramesOptions,
  StreamStats,
} from "./types.js";

export { nextTimestamp, shouldProcessFrame };

/** Maximum buffered results for `streamFrames({ latestOnly: false })`. */
export const MAX_ITERATOR_QUEUE = 64;
/** How many stopped-stream stats snapshots are kept per task id. */
export const MAX_CACHED_STREAM_STATS = 64;

interface StreamSink {
  deliver(
    result: ResultFor<ModelName>,
    frame: FrameResult<ModelName>,
    recordSkip: () => void,
  ): void;
  end(error?: MediaPipeError): void;
}

export interface StreamHandle {
  entry: Entry;
  source: FrameSource;
  sink: StreamSink;
  running: boolean;
  finished: boolean;
  prepared: boolean;
  paused: boolean;
  raf: number | null;
  lastMediaTime: number;
  lastProcessedAt: number | null;
  maxFps?: number;
  signal?: AbortSignal;
  detachAbort?: () => void;
  frames: number;
  skippedFrames: number;
  totalProcessingMs: number;
  lastProcessingMs: number;
  lastResultAt: number | null;
  lastError: MediaPipeError | null;
  fpsSamples: number[];
}

/** Injectable side effects so the stream scheduler can be unit-tested under Node. */
export interface StreamDeps {
  getEntry(taskId: string): Entry;
  assertInitialized(): void;
  prepareStream(entry: Entry): Promise<void>;
  detectVideo(entry: Entry, frame: FrameSource, nowMs: number): ResultFor<ModelName>;
  now(): number;
  requestAnimationFrame(cb: () => void): number;
  cancelAnimationFrame(id: number): void;
}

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

function pruneFps(samples: number[], now: number): void {
  const cutoff = now - 1000;
  let drop = 0;
  while (drop < samples.length && samples[drop] <= cutoff) drop++;
  if (drop > 0) samples.splice(0, drop);
}

function snapshotStats(h: StreamHandle, now: number): StreamStats {
  const recent = h.fpsSamples.filter((t) => t > now - 1000 && t <= now);
  return {
    frames: h.frames,
    skippedFrames: h.skippedFrames,
    fps: recent.length,
    avgProcessingMs: h.frames > 0 ? h.totalProcessingMs / h.frames : 0,
    lastProcessingMs: h.lastProcessingMs,
    lastResultAt: h.lastResultAt,
    paused: h.paused,
    lastError: h.lastError,
  };
}

/** Async iterator used by `streamFrames`. */
export class FrameIterator<K extends ModelName> implements AsyncIterableIterator<FrameResult<K>> {
  readonly taskId: string;
  readonly source: FrameSource;
  readonly options: unknown;
  started = false;
  finished = false;
  ended = false;
  endError: MediaPipeError | null = null;
  errorDelivered = false;
  handle: StreamHandle | null = null;
  latestOnly = true;
  latestPending: FrameResult<K> | null = null;
  queue: FrameResult<K>[] = [];
  waiters: Array<{
    resolve: (r: IteratorResult<FrameResult<K>>) => void;
    reject: (e: unknown) => void;
  }> = [];

  constructor(
    private readonly manager: StreamManager,
    taskId: string,
    source: FrameSource,
    options: unknown,
  ) {
    this.taskId = taskId;
    this.source = source;
    this.options = options;
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<FrameResult<K>> {
    return this;
  }

  async next(): Promise<IteratorResult<FrameResult<K>>> {
    if (this.finished) return { done: true, value: undefined };
    if (!this.started) {
      this.started = true;
      try {
        await this.manager.startIterator(this);
      } catch (e) {
        if (this.finished) return { done: true, value: undefined };
        const err = toMediaPipeError(e);
        this.ended = true;
        this.endError = err;
        this.finished = true;
        this.handle = null;
        return Promise.reject(err);
      }
    }
    if (this.finished) return { done: true, value: undefined };
    if (this.latestOnly) {
      if (this.latestPending !== null) {
        const value = this.latestPending;
        this.latestPending = null;
        return { done: false, value };
      }
    } else if (this.queue.length > 0) {
      return { done: false, value: this.queue.shift()! };
    }
    if (this.ended) {
      if (this.endError && !this.errorDelivered) {
        this.errorDelivered = true;
        this.finished = true;
        return Promise.reject(this.endError);
      }
      this.finished = true;
      return { done: true, value: undefined };
    }
    return new Promise<IteratorResult<FrameResult<K>>>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  onDeliver(frame: FrameResult<K>, recordSkip: () => void): void {
    if (this.ended || this.finished) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ done: false, value: frame });
      return;
    }
    if (this.latestOnly) {
      if (this.latestPending !== null) recordSkip();
      this.latestPending = frame;
      return;
    }
    this.queue.push(frame);
    if (this.queue.length > MAX_ITERATOR_QUEUE) {
      this.queue.shift();
      recordSkip();
    }
  }

  onEnd(error?: MediaPipeError): void {
    if (this.ended) return;
    this.ended = true;
    this.endError = error ?? null;
    this.latestPending = null;
    this.queue.length = 0;
    const waiters = this.waiters.splice(0);
    if (error) {
      for (const w of waiters) {
        this.errorDelivered = true;
        this.finished = true;
        w.reject(error);
      }
    } else {
      this.finished = true;
      for (const w of waiters) w.resolve({ done: true, value: undefined });
    }
  }

  return(value?: unknown): Promise<IteratorResult<FrameResult<K>>> {
    this.finished = true;
    this.ended = true;
    this.latestPending = null;
    this.queue.length = 0;
    const waiters = this.waiters.splice(0);
    for (const w of waiters) w.resolve({ done: true, value: undefined });
    const handle = this.handle;
    this.handle = null;
    if (handle) this.manager.stopOwned(this.taskId, handle);
    return Promise.resolve({ done: true, value: value as never });
  }

  throw(error?: unknown): Promise<IteratorResult<FrameResult<K>>> {
    void this.return();
    return Promise.reject(error);
  }
}

/** Stream registry/scheduler; the package root uses one shared instance. */
export class StreamManager {
  private readonly streams = new Map<string, StreamHandle>();
  private readonly lastStats = new Map<string, StreamStats>();

  constructor(private readonly deps: StreamDeps) {}

  start<K extends ModelName>(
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
      entry = this.deps.getEntry(taskId);
    } catch (e) {
      return Promise.reject(toMediaPipeError(e));
    }
    if (entry.closed) {
      return Promise.reject(new MediaPipeError(ErrorCodes.TASK_CLOSED, `task ${taskId} was closed`));
    }
    if (this.streams.has(taskId)) {
      return Promise.reject(
        new MediaPipeError(
          ErrorCodes.STREAM_RUNNING,
          `task ${taskId} already has a stream; call stopStream first`,
        ),
      );
    }
    const handle = this.createStreamHandle(
      entry,
      source,
      {
        deliver: (result) => {
          onResult(result as ResultFor<K>);
        },
        end: (error) => {
          if (!error) return;
          try {
            normalized.onError?.(error);
          } catch {
            /* an error handler must not throw back into the RAF loop */
          }
        },
      },
      normalized,
    );
    this.register(taskId, handle);
    const signal = normalized.signal;
    this.bindSignal(taskId, handle, signal);
    return this.deps.prepareStream(entry).then(
      () => {
        if (signal?.aborted) {
          this.stopOwned(taskId, handle);
          throw invalidArgument("signal", "was aborted before the stream started");
        }
        handle.prepared = true;
        if (handle.running && !handle.paused) this.tick(taskId);
      },
      (e) => {
        this.abandonStreamHandle(taskId, handle);
        throw toMediaPipeError(e);
      },
    );
  }

  /** Returns false when no stream was running for that task. */
  stop(taskId: string): boolean {
    const h = this.streams.get(taskId);
    if (!h) return false;
    this.finishStreamHandle(taskId, h);
    return true;
  }

  isRunning(taskId: string): boolean {
    return this.streams.has(taskId);
  }

  stopAll(): void {
    for (const id of [...this.streams.keys()]) this.stop(id);
  }

  clearStats(): void {
    this.lastStats.clear();
  }

  /** Stops a specific handle (used by iterator `return()` and signal abort). */
  stopOwned(taskId: string, h: StreamHandle): void {
    if (h.finished) return;
    this.finishStreamHandle(taskId, h);
  }

  pause(taskId: string): boolean {
    const h = this.streams.get(taskId);
    if (!h || h.paused || h.finished) return false;
    h.paused = true;
    if (h.raf !== null) {
      this.deps.cancelAnimationFrame(h.raf);
      h.raf = null;
      // The pending animation tick that was cancelled counts as a skipped frame.
      h.skippedFrames++;
    }
    return true;
  }

  resume(taskId: string): boolean {
    const h = this.streams.get(taskId);
    if (!h || !h.paused || h.finished) return false;
    h.paused = false;
    if (h.running && h.prepared && h.raf === null) this.tick(taskId);
    return true;
  }

  setSource(taskId: string, source: FrameSource): boolean {
    const h = this.streams.get(taskId);
    if (!h) return false;
    h.source = source;
    // New source starts its own media-time dedupe sequence; task timestamps
    // stay monotonic because entry.lastTs is untouched.
    h.lastMediaTime = -1;
    return true;
  }

  stats(taskId: string): StreamStats | null {
    const h = this.streams.get(taskId);
    if (h) return snapshotStats(h, this.deps.now());
    const cached = this.lastStats.get(taskId);
    return cached ? { ...cached } : null;
  }

  streamFrames<K extends ModelName>(
    taskId: string,
    source: FrameSource,
    opts?: StreamFramesOptions | unknown,
  ): AsyncIterableIterator<FrameResult<K>> {
    return new FrameIterator<K>(this, taskId, source, opts);
  }

  async startIterator<K extends ModelName>(it: FrameIterator<K>): Promise<void> {
    const normalized = normalizeStreamFramesOptions(it.options);
    it.latestOnly = normalized.latestOnly !== false;
    const signal = normalized.signal;
    if (signal?.aborted) {
      it.onEnd();
      return;
    }
    this.deps.assertInitialized();
    const entry = this.deps.getEntry(it.taskId);
    if (entry.closed) {
      throw new MediaPipeError(ErrorCodes.TASK_CLOSED, `task ${it.taskId} was closed`);
    }
    if (this.streams.has(it.taskId)) {
      throw new MediaPipeError(
        ErrorCodes.STREAM_RUNNING,
        `task ${it.taskId} already has a stream; call stopStream first`,
      );
    }
    const handle = this.createStreamHandle(
      entry,
      it.source,
      {
        deliver: (_result, frame, recordSkip) => {
          it.onDeliver(frame as FrameResult<K>, recordSkip);
        },
        end: (error) => {
          it.onEnd(error);
        },
      },
      normalized,
    );
    it.handle = handle;
    this.register(it.taskId, handle);
    this.bindSignal(it.taskId, handle, signal);
    try {
      await this.deps.prepareStream(entry);
    } catch (e) {
      if (it.handle === handle) it.handle = null;
      this.abandonStreamHandle(it.taskId, handle);
      throw toMediaPipeError(e);
    }
    handle.prepared = true;
    if (!handle.running || handle.finished) return;
    if (signal?.aborted) {
      this.stopOwned(it.taskId, handle);
      return;
    }
    if (!handle.paused) this.tick(it.taskId);
  }

  private createStreamHandle(
    entry: Entry,
    source: FrameSource,
    sink: StreamSink,
    opts: StartStreamOptions | StreamFramesOptions,
  ): StreamHandle {
    return {
      entry,
      source,
      sink,
      running: true,
      finished: false,
      prepared: false,
      paused: false,
      raf: null,
      lastMediaTime: -1,
      lastProcessedAt: null,
      maxFps: opts.maxFps,
      signal: opts.signal,
      frames: 0,
      skippedFrames: 0,
      totalProcessingMs: 0,
      lastProcessingMs: 0,
      lastResultAt: null,
      lastError: null,
      fpsSamples: [],
    };
  }

  private register(taskId: string, handle: StreamHandle): void {
    this.streams.set(taskId, handle);
    // A running stream's stats take over from any cached final snapshot.
    this.lastStats.delete(taskId);
  }

  private bindSignal(taskId: string, handle: StreamHandle, signal: AbortSignal | undefined): void {
    if (!signal) return;
    const onAbort = () => {
      this.stopOwned(taskId, handle);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    handle.detachAbort = () => signal.removeEventListener("abort", onAbort);
  }

  private finishStreamHandle(taskId: string, h: StreamHandle, error?: MediaPipeError): void {
    if (h.finished) return;
    h.finished = true;
    h.running = false;
    if (h.raf !== null) {
      this.deps.cancelAnimationFrame(h.raf);
      h.raf = null;
    }
    h.detachAbort?.();
    h.detachAbort = undefined;
    if (this.streams.get(taskId) === h) this.streams.delete(taskId);
    this.rememberStats(taskId, snapshotStats(h, this.deps.now()));
    h.sink.end(error);
  }

  private abandonStreamHandle(taskId: string, h: StreamHandle): void {
    if (h.finished) return;
    h.finished = true;
    h.running = false;
    if (h.raf !== null) {
      this.deps.cancelAnimationFrame(h.raf);
      h.raf = null;
    }
    h.detachAbort?.();
    h.detachAbort = undefined;
    if (this.streams.get(taskId) === h) this.streams.delete(taskId);
  }

  private rememberStats(taskId: string, stats: StreamStats): void {
    this.lastStats.delete(taskId);
    this.lastStats.set(taskId, stats);
    while (this.lastStats.size > MAX_CACHED_STREAM_STATS) {
      const oldest = this.lastStats.keys().next().value;
      if (oldest === undefined) break;
      this.lastStats.delete(oldest);
    }
  }

  private fail(taskId: string, h: StreamHandle, e: unknown): void {
    const err = toMediaPipeError(e);
    h.lastError = err;
    this.finishStreamHandle(taskId, h, err);
  }

  private tick(taskId: string): void {
    const h = this.streams.get(taskId);
    if (!h || !h.running || h.finished) return;
    if (h.paused) {
      h.skippedFrames++;
      return;
    }
    if (h.signal?.aborted) {
      this.finishStreamHandle(taskId, h);
      return;
    }
    h.raf = this.deps.requestAnimationFrame(() => this.tick(taskId));
    // Never call into MediaPipe while a task mutation (updateTask/setMode/
    // close) is queued or running on the entry's serial queue: WASM graph
    // reconfiguration must not interleave with detectForVideo. Skip the frame
    // without advancing lastMediaTime/timestamp/fps; the next scheduled tick
    // retries once the queue is idle.
    if (h.entry.queue?.busy === true) {
      h.skippedFrames++;
      return;
    }
    if (!hasNewFrame(h.source, h.lastMediaTime)) {
      h.skippedFrames++;
      return;
    }
    const now = this.deps.now();
    if (!shouldProcessFrame(now, h.lastProcessedAt, h.maxFps)) {
      h.skippedFrames++;
      return;
    }
    if (isVideoElementLike(h.source)) h.lastMediaTime = h.source.currentTime;

    const prevTs = typeof h.entry.lastTs === "number" ? h.entry.lastTs : 0;
    const ts = nextTimestamp(now, prevTs);
    let result: ResultFor<ModelName>;
    try {
      result = this.deps.detectVideo(h.entry, h.source, ts);
    } catch (e) {
      this.fail(taskId, h, e);
      return;
    }
    const finishedAt = this.deps.now();
    const processingMs = Math.max(0, finishedAt - now);
    if (!(h.entry.lastTs >= ts)) h.entry.lastTs = ts;
    const frameIndex = h.frames;
    h.frames++;
    h.totalProcessingMs += processingMs;
    h.lastProcessingMs = processingMs;
    h.lastProcessedAt = now;
    h.lastResultAt = finishedAt;
    h.fpsSamples.push(finishedAt);
    pruneFps(h.fpsSamples, finishedAt);
    const frame: FrameResult<ModelName> = {
      result,
      timestampMs: ts,
      frameIndex,
      processingMs,
    };
    try {
      h.sink.deliver(result, frame, () => {
        h.skippedFrames++;
      });
    } catch (e) {
      this.fail(
        taskId,
        h,
        new MediaPipeError(ErrorCodes.UNKNOWN, `onResult callback threw: ${String(e)}`),
      );
    }
  }
}

function defaultDeps(): StreamDeps {
  return {
    getEntry,
    assertInitialized,
    prepareStream,
    detectVideo: (entry, frame, nowMs) => detectVideo(entry, frame, nowMs),
    now: () => performance.now(),
    requestAnimationFrame: (cb) => requestAnimationFrame(cb),
    cancelAnimationFrame: (id) => cancelAnimationFrame(id),
  };
}

const defaultManager = new StreamManager(defaultDeps());

export function start<K extends ModelName>(
  taskId: string,
  source: FrameSource,
  onResult: (r: ResultFor<K>) => void,
  opts: StartStreamOptions = {},
): Promise<void> {
  return defaultManager.start(taskId, source, onResult, opts);
}

/** Returns false when no stream was running for that task. */
export function stop(taskId: string): boolean {
  return defaultManager.stop(taskId);
}

export function isRunning(taskId: string): boolean {
  return defaultManager.isRunning(taskId);
}

export function stopAll(): void {
  defaultManager.stopAll();
}

export function clearStats(): void {
  defaultManager.clearStats();
}

export function pause(taskId: string): boolean {
  return defaultManager.pause(taskId);
}

export function resume(taskId: string): boolean {
  return defaultManager.resume(taskId);
}

export function setSource(taskId: string, source: FrameSource): boolean {
  return defaultManager.setSource(taskId, source);
}

export function stats(taskId: string): StreamStats | null {
  return defaultManager.stats(taskId);
}

export function streamFrames<K extends ModelName>(
  taskId: string,
  source: FrameSource,
  opts?: StreamFramesOptions,
): AsyncIterableIterator<FrameResult<K>> {
  return defaultManager.streamFrames<K>(taskId, source, opts);
}
