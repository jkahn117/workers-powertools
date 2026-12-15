import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import { KVPersistenceLayer } from "../../../src/kv";
import { makeIdempotent, IdempotencyConflictError } from "../../../src/makeIdempotent";
import { IdempotencyConfig } from "../../../src/config";
import { hashPayload } from "../../../src/utils";
import { createFakeKV, settle } from "../fakes";
import type { FakeKVLocation } from "../fakes";

function layerFor(location: FakeKVLocation, keyPrefix?: string) {
  return new KVPersistenceLayer({ binding: location as unknown as KVNamespace, keyPrefix });
}

describe("KVPersistenceLayer", () => {
  let kv: ReturnType<typeof createFakeKV>;
  let location: FakeKVLocation;
  let layer: KVPersistenceLayer;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000_000);
    kv = createFakeKV();
    location = kv.location();
    layer = layerFor(location);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns undefined when no record exists", async () => {
    await expect(layer.getRecord("missing-key")).resolves.toBeUndefined();
  });

  it("stores and retrieves a record", async () => {
    await layer.putRecord({
      idempotencyKey: "key-1",
      status: "COMPLETED",
      expiresAt: Date.now() + 120_000,
      result: { ok: true },
    });

    const retrieved = await layer.getRecord("key-1");
    expect(retrieved).toMatchObject({ idempotencyKey: "key-1", status: "COMPLETED", result: { ok: true } });
  });

  it("treats an expired record as absent without writing to KV", async () => {
    await layer.putRecord({ idempotencyKey: "expired-key", status: "COMPLETED", expiresAt: Date.now() + 1000 });
    const writes = kv.writes.length;
    vi.setSystemTime(Date.now() + 1000);

    await expect(layer.getRecord("expired-key")).resolves.toBeUndefined();
    // A delete here could remove a newer claim made by another request, and counts against the
    // one-write-per-second limit for the key.
    expect(kv.writes.length).toBe(writes);
  });

  it("deleteRecord removes the key", async () => {
    const claimExpiresAt = Date.now() + 60_000;
    await layer.putRecord({ idempotencyKey: "del-key", status: "IN_PROGRESS", expiresAt: claimExpiresAt });
    vi.advanceTimersByTime(1000);

    await expect(layer.deleteRecord("del-key", claimExpiresAt)).resolves.toBe(true);

    expect(kv.central.has("idempotency:del-key")).toBe(false);
  });

  it("respects a custom keyPrefix option", async () => {
    await layerFor(location, "payments").putRecord({
      idempotencyKey: "k",
      status: "IN_PROGRESS",
      expiresAt: Date.now() + 60_000,
    });

    expect([...kv.central.keys()]).toEqual(["payments:k"]);
  });

  it("passes the remaining lifetime as expirationTtl", async () => {
    await layer.putRecord({ idempotencyKey: "ttl", status: "IN_PROGRESS", expiresAt: Date.now() + 3_600_000 });

    expect(kv.writes.at(-1)).toEqual({ key: "idempotency:ttl", expirationTtl: 3600 });
  });

  it("never passes an expirationTtl below KV's minimum of 60 seconds", async () => {
    await layer.putRecord({ idempotencyKey: "short", status: "IN_PROGRESS", expiresAt: Date.now() + 10_000 });

    expect(kv.writes.at(-1)).toEqual({ key: "idempotency:short", expirationTtl: 60 });
    // The record still expires on time: the stored expiresAt decides, not the KV TTL.
    vi.setSystemTime(Date.now() + 10_000);
    await expect(layer.getRecord("short")).resolves.toBeUndefined();
  });

  it("updateRecord replaces the claim it made", async () => {
    const claimExpiresAt = Date.now() + 60_000;
    await layer.putRecord({ idempotencyKey: "upd", status: "IN_PROGRESS", expiresAt: claimExpiresAt });
    vi.advanceTimersByTime(1000);

    const stored = await layer.updateRecord(
      {
        idempotencyKey: "upd",
        status: "COMPLETED",
        expiresAt: Date.now() + 3_600_000,
        result: 42,
        payloadHash: "abc",
      },
      claimExpiresAt,
    );

    expect(stored).toBe(true);

    await expect(layer.getRecord("upd")).resolves.toMatchObject({
      status: "COMPLETED",
      result: 42,
      payloadHash: "abc",
    });
  });

  it("updateRecord and deleteRecord leave a record that replaced the claim alone (best effort)", async () => {
    const newer = { idempotencyKey: "taken", status: "IN_PROGRESS" as const, expiresAt: Date.now() + 120_000 };
    await layer.putRecord(newer);
    vi.advanceTimersByTime(1000);
    const staleClaim = Date.now() + 60_000;

    await expect(
      layer.updateRecord({ idempotencyKey: "taken", status: "COMPLETED", expiresAt: Date.now() + 60_000 }, staleClaim),
    ).resolves.toBe(false);
    await expect(layer.deleteRecord("taken", staleClaim)).resolves.toBe(false);

    await expect(layer.getRecord("taken")).resolves.toMatchObject(newer);
  });

  it("putRecord throws IdempotencyConflictError when a live record is visible", async () => {
    await layer.putRecord({ idempotencyKey: "live", status: "IN_PROGRESS", expiresAt: Date.now() + 60_000 });

    await expect(
      layer.putRecord({ idempotencyKey: "live", status: "IN_PROGRESS", expiresAt: Date.now() + 60_000 }),
    ).rejects.toThrow(IdempotencyConflictError);
  });

  it("putRecord replaces an expired record", async () => {
    await layer.putRecord({ idempotencyKey: "old", status: "IN_PROGRESS", expiresAt: Date.now() + 5000 });
    vi.setSystemTime(Date.now() + 5000);

    await layer.putRecord({ idempotencyKey: "old", status: "IN_PROGRESS", expiresAt: Date.now() + 60_000 });

    await expect(layer.getRecord("old")).resolves.toMatchObject({ status: "IN_PROGRESS" });
  });

  it("retries a write that KV rejects with 429 for writing the same key within a second", async () => {
    const claimExpiresAt = Date.now() + 60_000;
    await layer.putRecord({ idempotencyKey: "fast", status: "IN_PROGRESS", expiresAt: claimExpiresAt });

    const update = layer.updateRecord(
      { idempotencyKey: "fast", status: "COMPLETED", expiresAt: Date.now() + 60_000 },
      claimExpiresAt,
    );

    await expect(settle(update)).resolves.toBe(true);
    await expect(layer.getRecord("fast")).resolves.toMatchObject({ status: "COMPLETED" });
  });

  describe("malformed records", () => {
    it.each([
      ["not JSON", "{oops"],
      ["not an object", "42"],
      ["an unknown status", JSON.stringify({ idempotencyKey: "bad", status: "DONE", expiresAt: 99_000_000 })],
      ["a missing expiresAt", JSON.stringify({ idempotencyKey: "bad", status: "COMPLETED" })],
      ["another key", JSON.stringify({ idempotencyKey: "other", status: "COMPLETED", expiresAt: 99_000_000 })],
      [
        "a non-string payloadHash",
        JSON.stringify({ idempotencyKey: "bad", status: "COMPLETED", expiresAt: 99_000_000, payloadHash: 1 }),
      ],
    ])("getRecord throws on a live record with %s", async (_label, raw) => {
      kv.central.set("idempotency:bad", { value: raw, expiresAt: Number.POSITIVE_INFINITY });

      await expect(layer.getRecord("bad")).rejects.toThrow(/malformed/);
      await expect(
        layer.putRecord({ idempotencyKey: "bad", status: "IN_PROGRESS", expiresAt: Date.now() + 60_000 }),
      ).rejects.toThrow(/malformed/);
    });

    it("treats a malformed record whose expiresAt has passed as absent", async () => {
      kv.central.set("idempotency:gone", {
        value: JSON.stringify({ status: "DONE", expiresAt: Date.now() - 1 }),
        expiresAt: Number.POSITIVE_INFINITY,
      });

      await expect(layer.getRecord("gone")).resolves.toBeUndefined();
    });

    it("reads a record written by 0.x", async () => {
      kv.central.set("idempotency:legacy", {
        value: JSON.stringify({
          idempotencyKey: "legacy",
          status: "COMPLETED",
          expiresAt: Date.now() + 60_000,
          result: 1,
        }),
        expiresAt: Number.POSITIVE_INFINITY,
      });

      await expect(layer.getRecord("legacy")).resolves.toMatchObject({ status: "COMPLETED", result: 1 });
    });
  });

  describe("with makeIdempotent", () => {
    const config = new IdempotencyConfig({ eventKeyPath: "id" });

    it("runs a sub-second function once despite KV's one-write-per-second limit", async () => {
      const handler = vi.fn().mockResolvedValue("ok");
      const idempotentFn = makeIdempotent(handler, { persistenceLayer: layer, config });

      await expect(settle(idempotentFn({ id: "a" }))).resolves.toBe("ok");
      await expect(settle(idempotentFn({ id: "a" }))).resolves.toBe("ok");
      expect(handler).toHaveBeenCalledOnce();
    });

    it("returns a stored undefined result instead of running again", async () => {
      const handler = vi.fn(async (_event: { id: string }) => {});
      const idempotentFn = makeIdempotent(handler, { persistenceLayer: layer, config });

      await settle(idempotentFn({ id: "void" }));
      await settle(idempotentFn({ id: "void" }));

      expect(handler).toHaveBeenCalledOnce();
    });

    it("rejects a duplicate in the same location while the first is in progress", async () => {
      let release!: () => void;
      const idempotentFn = makeIdempotent(
        () =>
          new Promise<void>((r) => {
            release = r;
          }),
        {
          persistenceLayer: layer,
          config,
        },
      );

      const first = idempotentFn({ id: "same-location" });
      await vi.waitFor(() => expect(kv.central.size).toBe(1));

      await expect(settle(idempotentFn({ id: "same-location" }))).rejects.toThrow(IdempotencyConflictError);

      release();
      await settle(first);
    });

    it("cannot stop concurrent first requests in different locations from both running (documented limit)", async () => {
      const handler = vi.fn().mockResolvedValue("ok");
      const inLocation = (where: FakeKVLocation) =>
        makeIdempotent(handler, { persistenceLayer: layerFor(where), config });

      // Both locations looked the key up recently, so each serves a cached miss for up to 60 seconds.
      const east = kv.location();
      const west = kv.location();
      const kvKey = `idempotency:${await hashPayload("race")}`;
      await east.get(kvKey);
      await west.get(kvKey);

      await settle(Promise.allSettled([inLocation(east)({ id: "race" }), inLocation(west)({ id: "race" })]));

      expect(handler).toHaveBeenCalledTimes(2);
    });
  });
});
