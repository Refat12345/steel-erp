/**
 * ─── In-process TTL cache ─────────────────────────────────────────────
 *
 * Never returns a value older than its TTL. `unstable_cache` cannot offer
 * that guarantee: once an entry expires it still returns the old value and
 * refreshes in the background, so the first visitor after a quiet period
 * gets data of arbitrary age (e.g. last night's figures under "today").
 *
 * Concurrent callers of the same key share one in-flight build, and a
 * failed build is never kept. Values are shared by reference: callers must
 * not mutate them.
 *
 * State lives in the Node process (production runs a single PM2 instance).
 * With several instances each one would keep its own copy, still bounded by
 * the same TTL.
 * ─────────────────────────────────────────────────────────────────────
 */

export interface TtlCache<T> {
  get(key: string, build: () => Promise<T>): Promise<T>;
}

export function createTtlCache<T>(ttlMs: number): TtlCache<T> {
  const entries = new Map<string, { startedAt: number; value: Promise<T> }>();

  return {
    get(key, build) {
      const now = Date.now();
      const hit = entries.get(key);
      if (hit && now - hit.startedAt < ttlMs) return hit.value;

      // Drop expired entries so date-based keys never accumulate.
      for (const [k, e] of entries) {
        if (now - e.startedAt >= ttlMs) entries.delete(k);
      }

      // Age counts from the build start: that is when the data was read.
      const entry = { startedAt: now, value: build() };
      entries.set(key, entry);
      entry.value.catch(() => {
        if (entries.get(key) === entry) entries.delete(key);
      });
      return entry.value;
    },
  };
}
