import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import { D1PersistenceLayer } from "../../../src/d1";
import { KVPersistenceLayer } from "../../../src/kv";
import { makeIdempotent, IdempotencyConflictError } from "../../../src/makeIdempotent";
import { IdempotencyResultNotStoredError } from "../../../src/errors";
import { IdempotencyConfig } from "../../../src/config";
import { hashPayload } from "../../../src/utils";
import type { PersistenceLayer } from "../../../src/persistence";
import { createFakeD1, createFakeKV, settle, D1_MAX_ROW_BYTES, KV_MAX_VALUE_BYTES } from "../fakes";

interface StoredRow {
  status: unknown;
  expiresAt: number;
  result: unknown;
}

interface StoreUnderTest {
  layer: PersistenceLayer;
  /** A result one byte too large for the store once serialised. */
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

/**
 * A function ran, but its result cannot be stored: it is too large for the store or cannot be
 * serialised. A record that the call completed takes the place of the result, so the function does
 * not run again while the result would have been kept.
 */
describe.each([
  ["D1", d1Store],
  ["KV", kvStore],
])("a result that cannot be stored (%s)", (_name, createStore) => {
  const config = new IdempotencyConfig({
    eventKeyPath: "id",
    expiresAfterSeconds: 3600,
    inProgressExpiresAfterSeconds: 60,
  });
  let store: StoreUnderTest;
  let key: string;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000_000);
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    store = createStore();
    await store.initialize();
    key = await hashPayload("big");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("returns a result too large to store, then answers retries during and after the claim's lifetime with IdempotencyResultNotStoredError", async () => {
    const handler = vi.fn(async (_event: { id: string }) => store.tooLarge);
    const idempotentFn = makeIdempotent(handler, { persistenceLayer: store.layer, config });

    await expect(settle(idempotentFn({ id: "big" }))).resolves.toBe(store.tooLarge);
    expect(store.read(key)?.status).toBe("COMPLETED_WITHOUT_RESULT");
    expect(store.read(key)?.result).toBeUndefined();
    expect(store.read(key)?.expiresAt).toBeGreaterThanOrEqual(10_000_000 + 3_600_000);
    expect(warn).toHaveBeenCalledOnce();

    vi.setSystemTime(10_000_000 + 2000);
    await expect(settle(idempotentFn({ id: "big" }))).rejects.toBeInstanceOf(IdempotencyResultNotStoredError);
    vi.setSystemTime(10_000_000 + 61_000);
    await expect(settle(idempotentFn({ id: "big" }))).rejects.toMatchObject({
      name: "IdempotencyResultNotStoredError",
    });
    vi.setSystemTime(10_000_000 + 3_599_000);
    await expect(settle(idempotentFn({ id: "big" }))).rejects.toBeInstanceOf(IdempotencyResultNotStoredError);

    expect(handler).toHaveBeenCalledOnce();
  });

  it("stores the same record for a result that cannot be serialised, such as a BigInt", async () => {
    const handler = vi.fn(async (_event: { id: string }) => ({ amount: 1n }));
    const idempotentFn = makeIdempotent(handler, { persistenceLayer: store.layer, config });

    await expect(settle(idempotentFn({ id: "big" }))).resolves.toEqual({ amount: 1n });
    vi.setSystemTime(10_000_000 + 61_000);
    await expect(settle(idempotentFn({ id: "big" }))).rejects.toBeInstanceOf(IdempotencyResultNotStoredError);

    expect(handler).toHaveBeenCalledOnce();
  });

  it("stores the value resultSummary returns and gives it back on the error", async () => {
    const idempotentFn = makeIdempotent(async (_event: { id: string }) => ({ id: "p-1", body: store.tooLarge }), {
      persistenceLayer: store.layer,
      config,
      resultSummary: (result) => ({ id: result.id }),
    });

    await settle(idempotentFn({ id: "big" }));
    vi.setSystemTime(10_000_000 + 2000);
    const retry = settle(idempotentFn({ id: "big" }));

    await expect(retry).rejects.toMatchObject({ summary: { id: "p-1" } });
    expect(store.read(key)).toMatchObject({ status: "COMPLETED_WITHOUT_RESULT", result: { id: "p-1" } });
  });

  it.each([
    [
      "throws",
      () => {
        throw new Error("summary failed");
      },
    ],
    ["returns something that cannot be serialised", () => ({ amount: 1n })],
    ["returns something too large to store", () => ({ body: store.tooLarge })],
  ])(
    "stores the completion record without a summary when resultSummary %s",
    async (_label, resultSummary: () => Record<string, unknown>) => {
      const handler = vi.fn(async (_event: { id: string }) => store.tooLarge);
      const idempotentFn = makeIdempotent(handler, { persistenceLayer: store.layer, config, resultSummary });

      await expect(settle(idempotentFn({ id: "big" }))).resolves.toBe(store.tooLarge);

      expect(store.read(key)?.status).toBe("COMPLETED_WITHOUT_RESULT");
      expect(store.read(key)?.result).toBeUndefined();
      vi.setSystemTime(10_000_000 + 61_000);
      const retry = settle(idempotentFn({ id: "big" }));
      await expect(retry).rejects.toBeInstanceOf(IdempotencyResultNotStoredError);
      await expect(retry).rejects.toMatchObject({ summary: undefined });
      expect(handler).toHaveBeenCalledOnce();
    },
  );

  it("stores the result when its write fails once and then succeeds", async () => {
    const updateRecord = vi.spyOn(store.layer, "updateRecord").mockRejectedValueOnce(new Error("storage blip"));
    const handler = vi.fn(async (_event: { id: string }) => "fits");
    const idempotentFn = makeIdempotent(handler, { persistenceLayer: store.layer, config });

    await expect(settle(idempotentFn({ id: "big" }))).resolves.toBe("fits");

    expect(store.read(key)).toMatchObject({ status: "COMPLETED", result: "fits" });
    expect(updateRecord.mock.calls.map(([record]) => record.status)).toEqual(["COMPLETED", "COMPLETED"]);
    vi.setSystemTime(10_000_000 + 2000);
    await expect(settle(idempotentFn({ id: "big" }))).resolves.toBe("fits");
    expect(handler).toHaveBeenCalledOnce();
  });

  it("stores the completion record when the result write fails twice", async () => {
    const updateRecord = vi
      .spyOn(store.layer, "updateRecord")
      .mockRejectedValueOnce(new Error("storage blip"))
      .mockRejectedValueOnce(new Error("storage blip"));
    const handler = vi.fn(async (_event: { id: string }) => "fits");
    const idempotentFn = makeIdempotent(handler, { persistenceLayer: store.layer, config });

    await expect(settle(idempotentFn({ id: "big" }))).resolves.toBe("fits");

    expect(store.read(key)?.status).toBe("COMPLETED_WITHOUT_RESULT");
    expect(updateRecord.mock.calls.map(([record]) => record.status)).toEqual([
      "COMPLETED",
      "COMPLETED",
      "COMPLETED_WITHOUT_RESULT",
    ]);
    expect(handler).toHaveBeenCalledOnce();
  });

  it("does not retry the write of a result that cannot be serialised", async () => {
    const updateRecord = vi.spyOn(store.layer, "updateRecord");
    const idempotentFn = makeIdempotent(async (_event: { id: string }) => ({ amount: 1n }), {
      persistenceLayer: store.layer,
      config,
    });

    await settle(idempotentFn({ id: "big" }));

    expect(store.read(key)?.status).toBe("COMPLETED_WITHOUT_RESULT");
    expect(updateRecord.mock.calls.map(([record]) => record.status)).toEqual(["COMPLETED", "COMPLETED_WITHOUT_RESULT"]);
  });

  it("keeps the claim when the completion record cannot be stored either", async () => {
    const updateRecord = vi.spyOn(store.layer, "updateRecord").mockRejectedValue(new Error("storage down"));
    const handler = vi.fn(async (_event: { id: string }) => store.tooLarge);
    const idempotentFn = makeIdempotent(handler, { persistenceLayer: store.layer, config });

    await expect(settle(idempotentFn({ id: "big" }))).resolves.toBe(store.tooLarge);

    // The result write and its retry, then the completion record.
    expect(updateRecord).toHaveBeenCalledTimes(3);
    expect(store.read(key)?.status).toBe("IN_PROGRESS");
    vi.setSystemTime(10_000_000 + 2000);
    await expect(settle(idempotentFn({ id: "big" }))).rejects.toBeInstanceOf(IdempotencyConflictError);
    expect(handler).toHaveBeenCalledOnce();
  });

  it("stores and returns a result under the limit as before", async () => {
    const fits = "x".repeat(1000);
    const handler = vi.fn(async (_event: { id: string }) => fits);
    const idempotentFn = makeIdempotent(handler, { persistenceLayer: store.layer, config });

    await settle(idempotentFn({ id: "big" }));
    vi.setSystemTime(10_000_000 + 2000);

    await expect(settle(idempotentFn({ id: "big" }))).resolves.toBe(fits);
    expect(store.read(key)).toMatchObject({ status: "COMPLETED", result: fits });
    expect(handler).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalled();
  });
});
