/**
 * Promise cache: concurrent callers asking for the same key share one load,
 * and a rejected load is evicted so a later call can retry.
 */
export class PromiseCache<K, V> {
  private readonly entries = new Map<K, Promise<V>>();

  /** Cached promise for `key`, if any (never triggers a load). */
  get(key: K): Promise<V> | undefined {
    return this.entries.get(key);
  }

  /** Returns the shared promise for `key`, loading it on first use. */
  load(key: K, loader: () => Promise<V>): Promise<V> {
    const hit = this.entries.get(key);
    if (hit) return hit;
    let pending: Promise<V>;
    pending = loader().catch((e) => {
      // Only evict our own entry; a `forget` + new load may have replaced it.
      if (this.entries.get(key) === pending) this.entries.delete(key);
      throw e;
    });
    this.entries.set(key, pending);
    return pending;
  }

  delete(key: K): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
