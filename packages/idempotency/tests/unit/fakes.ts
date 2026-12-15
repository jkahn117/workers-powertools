/**
 * In-memory fakes of the KV and D1 bindings that model the platform behaviour the persistence
 * layers depend on. Each operation yields to the event loop before it runs, so concurrent calls
 * interleave the way separate requests do.
 *
 * KV, per https://developers.cloudflare.com/kv/:
 * - Reads are served from a per-location cache for 60 seconds (the default `cacheTtl`), and
 *   negative lookups are cached too. KV says a write is usually visible at once in the location
 *   that made it, not always; the fake always makes it visible there, and elsewhere only after
 *   that cache expires.
 * - Concurrent writes to one key: the last write wins. There is no conditional write.
 * - `expirationTtl` below 60 is rejected (the message is the one Miniflare gives).
 * - More than one write to the same key per second is rejected with a 429.
 * - A value over 25 MiB is rejected with a 413 (https://developers.cloudflare.com/kv/platform/limits/).
 *   The message is the one Miniflare gives; that the production binding uses the same text is
 *   unverified. The rejected write does not count against the one-write-per-second limit.
 *
 * D1: statements run on a real SQLite engine (`node:sqlite`). Each statement is atomic, there are
 * no interactive transactions, binding `undefined` is rejected, and `run()` reports
 * `meta.changes`. A statement whose bound values add up to more than D1's 2,000,000-byte row limit
 * (https://developers.cloudflare.com/d1/platform/limits/) is rejected before it runs; counting
 * every bound value, including those in the WHERE clause, slightly overstates the row. The message
 * follows workerd's SQLite error format; that production D1 uses this text is unverified.
 */

import { DatabaseSync } from "node:sqlite";
import { vi } from "vite-plus/test";

const realSetTimeout = globalThis.setTimeout;

/**
 * Await a promise while fake timers are on. Hashing uses real async crypto, so a retry's timer may
 * be scheduled later than a fixed advance; jump to each timer only once one is pending.
 */
export async function settle<T>(promise: Promise<T>): Promise<T> {
  let done = false;
  promise.then(
    () => (done = true),
    () => (done = true),
  );
  while (!done) {
    await new Promise((resolve) => {
      realSetTimeout(resolve, 0);
    });
    if (vi.getTimerCount() > 0) {
      await vi.advanceTimersToNextTimerAsync();
    }
  }
  return promise;
}

const KV_CACHE_TTL_MS = 60_000;
export const KV_MAX_VALUE_BYTES = 25 * 1024 * 1024;
export const D1_MAX_ROW_BYTES = 2_000_000;

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

interface StoredValue {
  value: string;
  /** Physical expiry from `expirationTtl`, in ms. */
  expiresAt: number;
}

export interface FakeKVLocation {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export function createFakeKV(now: () => number = () => Date.now()) {
  const central = new Map<string, StoredValue>();
  const lastWriteAt = new Map<string, number>();
  const writes: Array<{ key: string; expirationTtl?: number }> = [];

  function readCentral(key: string): string | null {
    const stored = central.get(key);
    if (!stored || stored.expiresAt <= now()) {
      return null;
    }
    return stored.value;
  }

  function recordWrite(key: string) {
    const previous = lastWriteAt.get(key);
    if (previous !== undefined && now() - previous < 1000) {
      throw new Error("KV PUT failed: 429 Too Many Requests");
    }
    lastWriteAt.set(key, now());
  }

  /** One Cloudflare location, with its own read cache. */
  function location(): FakeKVLocation {
    const cache = new Map<string, { value: string | null; cachedUntil: number; expiresAt: number }>();

    return {
      async get(key) {
        await Promise.resolve();
        const cached = cache.get(key);
        if (cached && cached.cachedUntil > now()) {
          // Expiration takes precedence over the read cache.
          return cached.expiresAt <= now() ? null : cached.value;
        }
        const value = readCentral(key);
        cache.set(key, {
          value,
          cachedUntil: now() + KV_CACHE_TTL_MS,
          expiresAt: central.get(key)?.expiresAt ?? Number.POSITIVE_INFINITY,
        });
        return value;
      },
      async put(key, value, options) {
        await Promise.resolve();
        const ttl = options?.expirationTtl;
        if (ttl !== undefined && (!Number.isInteger(ttl) || ttl < 60)) {
          throw new Error(`KV PUT failed: 400 Invalid expiration_ttl of ${ttl}. Expiration TTL must be at least 60.`);
        }
        const length = byteLength(value);
        if (length > KV_MAX_VALUE_BYTES) {
          throw new Error(`KV PUT failed: 413 Value length of ${length} exceeds limit of ${KV_MAX_VALUE_BYTES}.`);
        }
        recordWrite(key);
        writes.push({ key, expirationTtl: ttl });
        const expiresAt = ttl === undefined ? Number.POSITIVE_INFINITY : now() + ttl * 1000;
        central.set(key, { value, expiresAt });
        cache.set(key, { value, cachedUntil: now() + KV_CACHE_TTL_MS, expiresAt });
      },
      async delete(key) {
        await Promise.resolve();
        recordWrite(key);
        central.delete(key);
        cache.set(key, { value: null, cachedUntil: now() + KV_CACHE_TTL_MS, expiresAt: Number.POSITIVE_INFINITY });
      },
    };
  }

  return { location, central, writes };
}

export interface FakeD1Statement {
  bind(...values: Array<unknown>): FakeD1Statement;
  first(): Promise<Record<string, unknown> | null>;
  run(): Promise<{ success: true; meta: { changes: number }; results: Array<unknown> }>;
}

function execute<T>(sql: string, values: Array<unknown>, operation: () => T): T {
  for (const value of values) {
    if (value === undefined) {
      throw new Error("D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'");
    }
  }
  const rowBytes = values.reduce<number>((sum, value) => sum + (typeof value === "string" ? byteLength(value) : 8), 0);
  if (rowBytes > D1_MAX_ROW_BYTES) {
    throw new Error("D1_ERROR: string or blob too big: SQLITE_TOOBIG");
  }
  try {
    return operation();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`D1_ERROR: ${message}: SQLITE_ERROR (${sql.trim().split(/\s+/)[0]})`, { cause: error });
  }
}

/**
 * A D1 binding backed by in-memory SQLite. `beforeStatement` runs before each statement and can
 * hold it back to force an interleaving.
 */
export function createFakeD1() {
  const db = new DatabaseSync(":memory:");
  const state = {
    beforeStatement: async (_sql: string, _values: Array<unknown>): Promise<void> => {
      await Promise.resolve();
    },
  };

  function prepare(sql: string): FakeD1Statement {
    let bound: Array<unknown> = [];
    const statement: FakeD1Statement = {
      bind(...values) {
        bound = values;
        return statement;
      },
      async first() {
        await state.beforeStatement(sql, bound);
        return execute(sql, bound, () => db.prepare(sql).get(...bound)) ?? null;
      },
      async run() {
        await state.beforeStatement(sql, bound);
        const result = execute(sql, bound, () => db.prepare(sql).run(...bound));
        return { success: true as const, meta: { changes: Number(result.changes) }, results: [] };
      },
    };
    return statement;
  }

  return { binding: { prepare }, db, state };
}
