/**
 * Small pure state helpers shared by the task registry and streams. Kept free
 * of WebView/MediaPipe imports so they can be unit-tested under Node.
 */

/** How many closed task ids are remembered for `MP_TASK_CLOSED` reporting. */
export const MAX_CLOSED_IDS = 512;

/** Per-task serial queue: runs one async operation at a time, in call order. */
export interface SerialQueue {
  run<T>(fn: () => Promise<T> | T): Promise<T>;
}

export function createSerialQueue(): SerialQueue {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    run<T>(fn: () => Promise<T> | T): Promise<T> {
      const result = tail.then(() => fn());
      // A rejected operation must not wedge the queue.
      tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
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
