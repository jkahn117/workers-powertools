import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import { D1PersistenceLayer } from "../../../src/d1";
import { makeIdempotent, IdempotencyConflictError } from "../../../src/makeIdempotent";
import { IdempotencyMalformedRecordError, IdempotencyResultNotStoredError } from "../../../src/errors";
import { IdempotencyConfig } from "../../../src/config";
import { createFakeD1 } from "../fakes";

describe("D1PersistenceLayer", () => {
  let d1: ReturnType<typeof createFakeD1>;
  let layer: D1PersistenceLayer;

  function insertRow(key: string, status: string, expiresAt: number | string, result: string | null = null) {
    d1.db
      .prepare("INSERT INTO idempotency_records (idempotency_key, status, expires_at, result) VALUES (?, ?, ?, ?)")
      .run(key, status, expiresAt, result);
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(10_000_000);
    d1 = createFakeD1();
    layer = new D1PersistenceLayer({ binding: d1.binding as unknown as D1Database });
    await layer.initialize();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns undefined when no record exists", async () => {
    await expect(layer.getRecord("missing")).resolves.toBeUndefined();
  });

  it("stores and retrieves a record", async () => {
    await layer.putRecord({
      idempotencyKey: "k",
      status: "IN_PROGRESS",
      expiresAt: Date.now() + 60_000,
      payloadHash: "hash",
    });

    await expect(layer.getRecord("k")).resolves.toEqual({
      idempotencyKey: "k",
      status: "IN_PROGRESS",
      expiresAt: Date.now() + 60_000,
      result: undefined,
      payloadHash: "hash",
    });
  });

  it("updateRecord stores the result and payload hash", async () => {
    await layer.putRecord({ idempotencyKey: "k", status: "IN_PROGRESS", expiresAt: Date.now() + 60_000 });

    const stored = await layer.updateRecord(
      {
        idempotencyKey: "k",
        status: "COMPLETED",
        expiresAt: Date.now() + 3_600_000,
        result: { id: 1 },
        payloadHash: "hash",
      },
      Date.now() + 60_000,
    );

    expect(stored).toBe(true);

    await expect(layer.getRecord("k")).resolves.toMatchObject({
      status: "COMPLETED",
      result: { id: 1 },
      payloadHash: "hash",
    });
  });

  it.each([null, 0, false, ""])("round-trips the result %j", async (result) => {
    await layer.putRecord({ idempotencyKey: "k", status: "IN_PROGRESS", expiresAt: Date.now() + 60_000 });
    await layer.updateRecord(
      { idempotencyKey: "k", status: "COMPLETED", expiresAt: Date.now() + 60_000, result },
      Date.now() + 60_000,
    );

    const record = await layer.getRecord("k");
    expect(record?.result).toBe(result);
  });

  describe("fenced to the claim", () => {
    const claim = { idempotencyKey: "k", status: "IN_PROGRESS" as const, expiresAt: 10_060_000 };
    const outcome = { idempotencyKey: "k", status: "COMPLETED" as const, expiresAt: 13_600_000, result: "A" };

    it.each([
      ["a newer claim", "IN_PROGRESS", 10_120_000],
      ["a completed record", "COMPLETED", 10_060_000],
    ])("updateRecord changes nothing and returns false over %s", async (_label, status, expiresAt) => {
      insertRow("k", status, expiresAt, '"B"');

      await expect(layer.updateRecord(outcome, claim.expiresAt)).resolves.toBe(false);

      expect(d1.db.prepare("SELECT status, result FROM idempotency_records").all()).toEqual([
        { status, result: '"B"' },
      ]);
    });

    it.each([
      ["a newer claim", "IN_PROGRESS", 10_120_000],
      ["a completed record", "COMPLETED", 10_060_000],
    ])("deleteRecord deletes nothing and returns false over %s", async (_label, status, expiresAt) => {
      insertRow("k", status, expiresAt, '"B"');

      await expect(layer.deleteRecord("k", claim.expiresAt)).resolves.toBe(false);

      expect(d1.db.prepare("SELECT status FROM idempotency_records").all()).toEqual([{ status }]);
    });

    it("deleteRecord deletes the claim it made and returns true", async () => {
      await layer.putRecord(claim);

      await expect(layer.deleteRecord("k", claim.expiresAt)).resolves.toBe(true);
      expect(d1.db.prepare("SELECT * FROM idempotency_records").all()).toEqual([]);
    });
  });

  it("putRecord throws IdempotencyConflictError when a live record exists", async () => {
    await layer.putRecord({ idempotencyKey: "k", status: "IN_PROGRESS", expiresAt: Date.now() + 60_000 });

    await expect(
      layer.putRecord({ idempotencyKey: "k", status: "IN_PROGRESS", expiresAt: Date.now() + 60_000 }),
    ).rejects.toThrow(IdempotencyConflictError);
  });

  it("putRecord replaces an expired record", async () => {
    insertRow("k", "COMPLETED", Date.now() - 1, '"old"');

    await layer.putRecord({ idempotencyKey: "k", status: "IN_PROGRESS", expiresAt: Date.now() + 60_000 });

    await expect(layer.getRecord("k")).resolves.toMatchObject({ status: "IN_PROGRESS", result: undefined });
  });

  it("putRecord takes over a live row with status EXPIRED, which 0.x's status type allowed", async () => {
    insertRow("k", "EXPIRED", Date.now() + 60_000, '"old"');

    await layer.putRecord({ idempotencyKey: "k", status: "IN_PROGRESS", expiresAt: Date.now() + 60_000 });

    await expect(layer.getRecord("k")).resolves.toMatchObject({ status: "IN_PROGRESS", result: undefined });
  });

  it("a request that read an expired record cannot remove a newer claim", async () => {
    insertRow("k", "IN_PROGRESS", Date.now() - 1);
    let releaseFirstDelete!: () => void;
    const firstDeleteHeld = new Promise<void>((resolve) => {
      releaseFirstDelete = resolve;
    });
    let deletes = 0;
    d1.state.beforeStatement = async (sql) => {
      await Promise.resolve();
      if (sql.trim().startsWith("DELETE") && deletes++ === 0) {
        await firstDeleteHeld;
      }
    };

    // Request B reads the expired record, then stalls.
    let staleReadSettled = false;
    const staleRead = layer.getRecord("k").finally(() => (staleReadSettled = true));
    await vi.waitFor(() => expect(deletes > 0 || staleReadSettled).toBe(true));
    // Request A claims the key in the meantime.
    const claim = { idempotencyKey: "k", status: "IN_PROGRESS" as const, expiresAt: Date.now() + 60_000 };
    await layer.getRecord("k");
    await layer.putRecord(claim);
    releaseFirstDelete();
    await expect(staleRead).resolves.toBeUndefined();

    await expect(layer.getRecord("k")).resolves.toMatchObject(claim);
  });

  it("rejects an unsafe tableName", () => {
    expect(
      () => new D1PersistenceLayer({ binding: d1.binding as unknown as D1Database, tableName: "x; DROP TABLE y" }),
    ).toThrow(TypeError);
  });

  describe("malformed records", () => {
    it("getRecord throws IdempotencyMalformedRecordError on a live record with an unknown status", async () => {
      insertRow("k", "DONE", Date.now() + 60_000);

      await expect(layer.getRecord("k")).rejects.toBeInstanceOf(IdempotencyMalformedRecordError);
    });

    it("getRecord throws IdempotencyMalformedRecordError on a live record whose result is not JSON", async () => {
      insertRow("k", "COMPLETED", Date.now() + 60_000, "{oops");

      await expect(layer.getRecord("k")).rejects.toBeInstanceOf(IdempotencyMalformedRecordError);
    });

    it("keeps a row whose expires_at is not a number blocked until it is deleted", async () => {
      insertRow("k", "COMPLETED", "soon", '"done"');
      vi.setSystemTime(Date.now() + 10 * 365 * 86_400_000);

      await expect(layer.getRecord("k")).rejects.toBeInstanceOf(IdempotencyMalformedRecordError);
      await expect(
        layer.putRecord({ idempotencyKey: "k", status: "IN_PROGRESS", expiresAt: Date.now() + 60_000 }),
      ).rejects.toThrow(IdempotencyConflictError);
    });

    it("treats a malformed record whose expiresAt has passed as absent", async () => {
      insertRow("k", "DONE", Date.now() - 1, "{oops");

      await expect(layer.getRecord("k")).resolves.toBeUndefined();
    });
  });

  describe("with makeIdempotent", () => {
    const config = new IdempotencyConfig({ eventKeyPath: "id" });

    it("runs the function once for concurrent first requests", async () => {
      const handler = vi.fn(async () => "ok");
      const idempotentFn = makeIdempotent(handler, { persistenceLayer: layer, config });

      const results = await Promise.allSettled([1, 2, 3, 4, 5].map(() => idempotentFn({ id: "same" })));

      expect(handler).toHaveBeenCalledOnce();
      // Each request either ran, replayed the stored result, or saw the claim in progress.
      for (const result of results) {
        if (result.status === "fulfilled") {
          expect(result.value).toBe("ok");
        } else {
          expect(result.reason).toBeInstanceOf(IdempotencyConflictError);
        }
      }
    });

    it("runs the function once for concurrent retries after the record expired", async () => {
      const handler = vi.fn(async () => "ok");
      const idempotentFn = makeIdempotent(handler, { persistenceLayer: layer, config });
      await idempotentFn({ id: "again" });
      vi.setSystemTime(Date.now() + 3_600_001);

      await Promise.allSettled([1, 2, 3].map(() => idempotentFn({ id: "again" })));

      expect(handler).toHaveBeenCalledTimes(2);
    });

    it("returns a result it cannot store, such as a BigInt, and stores that the call completed", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const handler = vi.fn(async (_event: { id: string }) => ({ amount: 1n }));
      const idempotentFn = makeIdempotent(handler, { persistenceLayer: layer, config });

      await expect(idempotentFn({ id: "big" })).resolves.toEqual({ amount: 1n });

      expect(warn).toHaveBeenCalledOnce();
      expect(d1.db.prepare("SELECT status, result FROM idempotency_records").all()).toEqual([
        { status: "COMPLETED_WITHOUT_RESULT", result: null },
      ]);
      await expect(idempotentFn({ id: "big" })).rejects.toThrow(IdempotencyResultNotStoredError);
      expect(handler).toHaveBeenCalledOnce();
      warn.mockRestore();
    });

    it("returns a stored undefined result instead of running again", async () => {
      const handler = vi.fn(async (_event: { id: string }) => {});
      const idempotentFn = makeIdempotent(handler, { persistenceLayer: layer, config });

      await idempotentFn({ id: "void" });
      await idempotentFn({ id: "void" });

      expect(handler).toHaveBeenCalledOnce();
    });
  });
});
