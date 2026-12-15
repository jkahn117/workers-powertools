import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import { KVPersistenceLayer } from "../../../src/kv";
import { makeIdempotent, IdempotencyConflictError } from "../../../src/makeIdempotent";
import { IdempotencyMalformedRecordError } from "../../../src/errors";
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

  it("putRecord does not retry a 429: another request just wrote the key, so it is a conflict", async () => {
    // Both locations looked the key up recently, so each serves a cached miss.
    const east = kv.location();
    const west = kv.location();
    await east.get("idempotency:race429");
    await west.get("idempotency:race429");
    const claim = { idempotencyKey: "race429", status: "IN_PROGRESS" as const, expiresAt: Date.now() + 60_000 };
    await layerFor(east).putRecord({ ...claim, payloadHash: "east" });

    await expect(settle(layerFor(west).putRecord({ ...claim, payloadHash: "west" }))).rejects.toThrow(
      IdempotencyConflictError,
    );

    expect(JSON.parse(kv.central.get("idempotency:race429")!.value)).toMatchObject({ payloadHash: "east" });
  });

  it("does not retry an error that is not KV's 429, even one containing those digits", async () => {
    const put = vi.fn(async () => {
      throw new Error("KV PUT failed: 413 Value length of 26214429 exceeds limit of 26214400.");
    });
    const failing = new KVPersistenceLayer({
      binding: { get: async () => null, put, delete: put } as unknown as KVNamespace,
    });

    await expect(
      settle(failing.updateRecord({ idempotencyKey: "big", status: "COMPLETED", expiresAt: Date.now() + 60_000 }, 1)),
    ).rejects.toThrow(/413/);
    expect(put).toHaveBeenCalledOnce();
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

      await expect(layer.getRecord("bad")).rejects.toBeInstanceOf(IdempotencyMalformedRecordError);
      await expect(
        layer.putRecord({ idempotencyKey: "bad", status: "IN_PROGRESS", expiresAt: Date.now() + 60_000 }),
      ).rejects.toBeInstanceOf(IdempotencyMalformedRecordError);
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

    it("rejects a duplicate in the same location once the claim is visible there", async () => {
      // KV says a write is usually visible at once in the location that made it, not always. The
      // fake makes it visible at once, so this shows the check works, not that KV guarantees it.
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

    it("cannot stop a second location that serves a cached miss from running too (documented limit)", async () => {
      const handler = vi.fn().mockResolvedValue("ok");
      const inLocation = (where: FakeKVLocation) =>
        makeIdempotent(handler, { persistenceLayer: layerFor(where), config });

      // Both locations looked the key up recently, so each serves a cached miss for up to 60 seconds.
      const east = kv.location();
      const west = kv.location();
      const kvKey = `idempotency:${await hashPayload("race")}`;
      await east.get(kvKey);
      await west.get(kvKey);

      // West's request arrives after east's claim but within west's 60-second cached miss. Within one
      // second of east's write, KV's 429 turns it into a conflict instead.
      await settle(inLocation(east)({ id: "race" }));
      vi.advanceTimersByTime(1500);
      await settle(inLocation(west)({ id: "race" }));

      expect(handler).toHaveBeenCalledTimes(2);
    });
  });
});
