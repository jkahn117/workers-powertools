import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import { D1PersistenceLayer } from "../../../src/d1";
import { KVPersistenceLayer } from "../../../src/kv";
import { makeIdempotent, IdempotencyConflictError } from "../../../src/makeIdempotent";
import { IdempotencyConfig } from "../../../src/config";
import { hashPayload } from "../../../src/utils";
import type { PersistenceLayer } from "../../../src/persistence";
import { createFakeD1, createFakeKV, settle, D1_MAX_ROW_BYTES, KV_MAX_VALUE_BYTES } from "../fakes";

/** What a store holds for a key, read past the layer. */
interface StoredRow {
  status: unknown;
  expiresAt: number;
  result: unknown;
}

interface StoreUnderTest {
  layer: PersistenceLayer;
  /** A result too large for the store once serialised. */
  tooLarge: string;
  initialize(): Promise<void>;
  read(key: string): StoredRow | undefined;
}

function d1Store(): StoreUnderTest {
  const d1 = createFakeD1();
  const layer = new D1PersistenceLayer({ binding: d1.binding as unknown as D1Database });
  return {
    layer,
    tooLarge: "x".repeat(D1_MAX_ROW_BYTES),
    initialize: () => layer.initialize(),
    read(key) {
      const row = d1.db
        .prepare("SELECT status, expires_at, result FROM idempotency_records WHERE idempotency_key = ?")
        .get(key);
      if (!row) {
        return undefined;
      }
      const result = row["result"];
      return {
        status: row["status"],
        expiresAt: Number(row["expires_at"]),
        result: typeof result === "string" ? JSON.parse(result) : undefined,
      };
    },
  };
}

function kvStore(): StoreUnderTest {
  const kv = createFakeKV();
  const layer = new KVPersistenceLayer({ binding: kv.location() as unknown as KVNamespace });
  return {
    layer,
    tooLarge: "x".repeat(KV_MAX_VALUE_BYTES),
    initialize: async () => {},
    read(key) {
      const stored = kv.central.get(`idempotency:${key}`);
      if (!stored || stored.expiresAt <= Date.now()) {
        return undefined;
      }
      const parsed: unknown = JSON.parse(stored.value);
      return parsed as StoredRow;
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Run A claims a key and is still running when its claim expires. Run B then takes the key over.
 * A's later write or release must not touch B's claim or B's result.
 */
describe.each([
  ["D1", d1Store],
  ["KV, one location", kvStore],
])("a run that outlives its claim (%s)", (_name, createStore) => {
  const config = new IdempotencyConfig({ eventKeyPath: "id", inProgressExpiresAfterSeconds: 60 });
  let store: StoreUnderTest;
  let key: string;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000_000);
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    store = createStore();
    await store.initialize();
    key = await hashPayload("slow");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function wrap(fn: () => Promise<string>) {
    return makeIdempotent(fn, { persistenceLayer: store.layer, config });
  }

  /** Starts run A and returns once its claim has expired. Wrapped, since an async function would await it. */
  async function startRunAAndOutliveItsClaim(a: Promise<string>): Promise<{ runA: Promise<string>; claimA: number }> {
    const runA = wrap(() => a)({ id: "slow" });
    runA.catch(() => {});
    await vi.waitFor(() => expect(store.read(key)?.status).toBe("IN_PROGRESS"));
    const claimA = store.read(key)!.expiresAt;
    vi.setSystemTime(claimA);
    return { runA, claimA };
  }

  it("A finishing after B completed returns A's result to A and keeps B's", async () => {
    const a = deferred<string>();
    const { runA } = await startRunAAndOutliveItsClaim(a.promise);
    await expect(settle(wrap(async () => "B")({ id: "slow" }))).resolves.toBe("B");

    a.resolve("A");

    await expect(settle(runA)).resolves.toBe("A");
    expect(store.read(key)).toMatchObject({ status: "COMPLETED", result: "B" });
    expect(warn).toHaveBeenCalledOnce();
    const third = vi.fn(async () => "C");
    await expect(settle(wrap(third)({ id: "slow" }))).resolves.toBe("B");
    expect(third).not.toHaveBeenCalled();
  });

  it("A throwing while B runs leaves B's claim in place", async () => {
    const a = deferred<string>();
    const b = deferred<string>();
    const { runA, claimA } = await startRunAAndOutliveItsClaim(a.promise);
    const runB = wrap(() => b.promise)({ id: "slow" });
    await vi.waitFor(() => expect(store.read(key)?.expiresAt).toBeGreaterThan(claimA));

    a.reject(new Error("A failed"));

    await expect(settle(runA)).rejects.toThrow("A failed");
    expect(store.read(key)?.status).toBe("IN_PROGRESS");
    await expect(settle(wrap(async () => "C")({ id: "slow" }))).rejects.toThrow(IdempotencyConflictError);
    expect(warn).toHaveBeenCalledOnce();

    b.resolve("B");
    await expect(settle(runB)).resolves.toBe("B");
    expect(store.read(key)).toMatchObject({ status: "COMPLETED", result: "B" });
  });

  it("A throwing after B completed leaves B's result in place", async () => {
    const a = deferred<string>();
    const { runA } = await startRunAAndOutliveItsClaim(a.promise);
    await expect(settle(wrap(async () => "B")({ id: "slow" }))).resolves.toBe("B");

    a.reject(new Error("A failed"));

    await expect(settle(runA)).rejects.toThrow("A failed");
    expect(store.read(key)).toMatchObject({ status: "COMPLETED", result: "B" });
    const third = vi.fn(async () => "C");
    await expect(settle(wrap(third)({ id: "slow" }))).resolves.toBe("B");
    expect(third).not.toHaveBeenCalled();
  });

  it("A finishing with a result too large to store after B completed writes no completion record over B's", async () => {
    const a = deferred<string>();
    const { runA } = await startRunAAndOutliveItsClaim(a.promise);
    await expect(settle(wrap(async () => "B")({ id: "slow" }))).resolves.toBe("B");

    a.resolve(store.tooLarge);

    await expect(settle(runA)).resolves.toBe(store.tooLarge);
    expect(store.read(key)).toMatchObject({ status: "COMPLETED", result: "B" });
    await expect(settle(wrap(async () => "C")({ id: "slow" }))).resolves.toBe("B");
  });

  it("A finishing with a result too large to store while B runs leaves B's claim in place", async () => {
    const a = deferred<string>();
    const b = deferred<string>();
    const { runA, claimA } = await startRunAAndOutliveItsClaim(a.promise);
    const runB = wrap(() => b.promise)({ id: "slow" });
    await vi.waitFor(() => expect(store.read(key)?.expiresAt).toBeGreaterThan(claimA));
    const claimB = store.read(key)!.expiresAt;

    a.resolve(store.tooLarge);

    await expect(settle(runA)).resolves.toBe(store.tooLarge);
    expect(store.read(key)).toMatchObject({ status: "IN_PROGRESS", expiresAt: claimB });
    await expect(settle(wrap(async () => "C")({ id: "slow" }))).rejects.toThrow(IdempotencyConflictError);

    b.resolve("B");
    await expect(settle(runB)).resolves.toBe("B");
    expect(store.read(key)).toMatchObject({ status: "COMPLETED", result: "B" });
  });
});

/**
 * The result write reaches the store and then throws, for example because the connection drops
 * before the reply arrives. The writes that follow it must not replace the stored result, and the
 * warning must not blame a takeover that did not happen.
 */
describe.each([
  ["D1", d1Store],
  ["KV, one location", kvStore],
])("a result write that commits and then throws (%s)", (_name, createStore) => {
  const config = new IdempotencyConfig({ eventKeyPath: "id", inProgressExpiresAfterSeconds: 60 });
  const commitError = new Error("connection lost after the write");
  let store: StoreUnderTest;
  let key: string;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000_000);
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    store = createStore();
    await store.initialize();
    key = await hashPayload("flaky");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** The first result write commits and then throws; with `retryFails`, later result writes throw without writing. */
  function failAfterCommit({ retryFails }: { retryFails: boolean }) {
    const update = store.layer.updateRecord.bind(store.layer);
    let resultWrites = 0;
    vi.spyOn(store.layer, "updateRecord").mockImplementation(async (record, claimExpiresAt) => {
      if (record.status === "COMPLETED" && ++resultWrites === 1) {
        await update(record, claimExpiresAt);
        throw commitError;
      }
      if (record.status === "COMPLETED" && retryFails) {
        throw new Error("storage down");
      }
      return update(record, claimExpiresAt);
    });
  }

  it.each([
    ["its retry finds the claim gone", false],
    ["its retry fails too, so the completion record is written", true],
  ])("keeps the stored result when %s", async (_label, retryFails) => {
    failAfterCommit({ retryFails });
    const handler = vi.fn(async (_event: { id: string }) => "done");
    const idempotentFn = makeIdempotent(handler, { persistenceLayer: store.layer, config });

    await expect(settle(idempotentFn({ id: "flaky" }))).resolves.toBe("done");

    expect(store.read(key)).toMatchObject({ status: "COMPLETED", result: "done" });
    vi.setSystemTime(10_000_000 + 61_000);
    await expect(settle(idempotentFn({ id: "flaky" }))).resolves.toBe("done");
    expect(handler).toHaveBeenCalledOnce();
  });

  it.each([
    ["its retry finds the claim gone", false],
    ["the completion record finds the claim gone", true],
  ])("logs the original error, without blaming a takeover, when %s", async (_label, retryFails) => {
    failAfterCommit({ retryFails });
    const idempotentFn = makeIdempotent(async (_event: { id: string }) => "done", {
      persistenceLayer: store.layer,
      config,
    });

    await settle(idempotentFn({ id: "flaky" }));

    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.not.stringContaining("expired"), commitError);
  });
});
