import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createTtlCache } from "./ttl-cache";

const TTL_MS = 30_000;

describe("createTtlCache", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 5, 7, 18, 0, 0, 0));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reuses the value inside the TTL", async () => {
    const cache = createTtlCache<string>(TTL_MS);
    const build = vi.fn(async () => "first");

    await cache.get("today", build);
    vi.advanceTimersByTime(TTL_MS - 1);

    expect(await cache.get("today", build)).toBe("first");
    expect(build).toHaveBeenCalledOnce();
  });

  it("rebuilds after a long idle period instead of returning the old value", async () => {
    const cache = createTtlCache<string>(TTL_MS);
    await cache.get("today", async () => "last evening");

    // Nobody opens the dashboard until the next morning.
    vi.setSystemTime(new Date(2026, 5, 8, 8, 5, 0, 0));

    expect(await cache.get("today", async () => "this morning")).toBe(
      "this morning",
    );
  });

  it("shares one in-flight build between concurrent callers", async () => {
    const cache = createTtlCache<string>(TTL_MS);
    const build = vi.fn(async () => "value");

    await Promise.all([cache.get("k", build), cache.get("k", build)]);

    expect(build).toHaveBeenCalledOnce();
  });

  it("keeps keys independent", async () => {
    const cache = createTtlCache<string>(TTL_MS);

    expect(await cache.get("today", async () => "a")).toBe("a");
    expect(await cache.get("month", async () => "b")).toBe("b");
  });

  it("does not cache a failed build", async () => {
    const cache = createTtlCache<string>(TTL_MS);

    await expect(
      cache.get("k", async () => {
        throw new Error("db down");
      }),
    ).rejects.toThrow("db down");

    expect(await cache.get("k", async () => "recovered")).toBe("recovered");
  });
});
