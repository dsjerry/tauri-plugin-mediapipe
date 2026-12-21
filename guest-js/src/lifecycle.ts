/**
 * Small pure state helpers shared by the task registry and streams. Kept free
 * of WebView/MediaPipe imports so they can be unit-tested under Node.
 */

/** How many closed task ids are remembered for `MP_TASK_CLOSED` reporting. */
export const MAX_CLOSED_IDS = 512;

/** Per-task serial queue: runs one async operation at a time, in call order. */
export interface SerialQueue {
  run<T>(fn: () => Promise<T> | T): Promise<T>;
  /** Number of operations currently running or waiting to run. */
  readonly pending: number;
  /** True while an operation is running or queued. */
  readonly busy: boolean;
}

export function createSerialQueue(): SerialQueue {
  let tail: Promise<unknown> = Promise.resolve();
  let pending = 0;
  const settle = () => {
    pending--;
  };
  return {
    run<T>(fn: () => Promise<T> | T): Promise<T> {
      // Count the operation from the moment it is enqueued so callers can see
      // a queued-but-not-yet-started mutation as busy too.
      pending++;
      const result = tail.then(() => fn());
      // A rejected operation must not wedge the queue.
      tail = result.then(
        () => undefined,
        () => undefined,
      );
      // Registered before `result` is returned, so any caller awaiting it sees
      // `busy === false` on resume. The derived promise never rejects.
      result.then(settle, settle);
      return result;
    },
    get pending() {
      return pending;
    },
    get busy() {
      return pending > 0;
    },
  };
}

/** MediaPipe requires strictly increasing timestamps; wall clock + 1 does that. */
export function nextTimestamp(now: number, last: number): number {
  return Math.max(now, last + 1);
}

/** Remember a closed task id; the oldest ids are evicted past `limit`. */
export function rememberClosedId(closed: Set<string>, id: string, limit: number = MAX_CLOSED_IDS): void {
  closed.delete(id);
  closed.add(id);
  while (closed.size > limit) {
    const oldest = closed.values().next().value;
    if (oldest === undefined) break;
    closed.delete(oldest);
  }
}

/**
 * Optional stream frame-rate cap. `lastProcessedAt === null` means no frame has
 * been processed yet, so the first frame always goes through.
 */
export function shouldProcessFrame(
  now: number,
  lastProcessedAt: number | null,
  maxFps: number | undefined,
): boolean {
  if (maxFps === undefined || lastProcessedAt === null) return true;
  // A non-monotonic clock reading (or reset) must not stall the stream forever.
  if (!(now >= lastProcessedAt)) return true;
  return now - lastProcessedAt >= 1000 / maxFps;
}
