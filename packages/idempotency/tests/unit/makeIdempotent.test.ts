import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import { makeIdempotent, IdempotencyConflictError, IdempotencyPayloadMismatchError } from "../../src/makeIdempotent";
import { IdempotencyConfig } from "../../src/config";
import { IdempotencyInvalidEventError, IdempotencyResultNotStoredError } from "../../src/errors";
import { hashPayload } from "../../src/utils";
import type { PersistenceLayer, IdempotencyRecord } from "../../src/persistence";

function holdsClaim(stored: IdempotencyRecord | undefined, claimExpiresAt: number): boolean {
  return stored?.status === "IN_PROGRESS" && stored.expiresAt === claimExpiresAt;
}

/**
 * In-memory persistence layer that keeps the `PersistenceLayer` contract: `getRecord` hides
 * expired records and `putRecord` refuses to replace a live one.
 */
function makeMemoryLayer(): PersistenceLayer & { store: Map<string, IdempotencyRecord> } {
  const store = new Map<string, IdempotencyRecord>();
  return {
    store,
    async getRecord(key) {
      const record = store.get(key);
      if (!record || record.expiresAt <= Date.now()) {
        return undefined;
      }
      return structuredClone(record);
    },
    async putRecord(record) {
      const existing = store.get(record.idempotencyKey);
      if (existing && existing.expiresAt > Date.now()) {
        throw new IdempotencyConflictError(record.idempotencyKey);
      }
      store.set(record.idempotencyKey, structuredClone(record));
    },
    async updateRecord(record, claimExpiresAt) {
      if (!holdsClaim(store.get(record.idempotencyKey), claimExpiresAt)) {
        return false;
      }
      store.set(record.idempotencyKey, structuredClone(record));
      return true;
    },
    async deleteRecord(key, claimExpiresAt) {
      if (!holdsClaim(store.get(key), claimExpiresAt)) {
        return false;
      }
      store.delete(key);
      return true;
    },
  };
}

function onlyRecord(layer: { store: Map<string, IdempotencyRecord> }): IdempotencyRecord {
  const records = [...layer.store.values()];
  expect(records).toHaveLength(1);
  return records[0]!;
}

describe("makeIdempotent", () => {
  let persistence: ReturnType<typeof makeMemoryLayer>;
  const config = new IdempotencyConfig({
    eventKeyPath: "orderId",
    expiresAfterSeconds: 60,
  });

  beforeEach(() => {
    persistence = makeMemoryLayer();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("executes the function on first call", async () => {
    const handler = vi.fn().mockResolvedValue({ status: "ok" });
    const idempotentFn = makeIdempotent(handler, { persistenceLayer: persistence, config });

    const result = await idempotentFn({ orderId: "order-1" });

    expect(handler).toHaveBeenCalledOnce();
    expect(result).toEqual({ status: "ok" });
  });

  it("returns the stored result on duplicate call without re-executing", async () => {
    const handler = vi.fn().mockResolvedValue({ status: "ok" });
    const idempotentFn = makeIdempotent(handler, { persistenceLayer: persistence, config });

    await idempotentFn({ orderId: "order-2" });
    const second = await idempotentFn({ orderId: "order-2" });

    expect(handler).toHaveBeenCalledOnce();
    expect(second).toEqual({ status: "ok" });
  });

  it("throws IdempotencyConflictError for an in-progress duplicate", async () => {
    let resolve!: () => void;
    const slow = makeIdempotent(
      () =>
        new Promise<void>((r) => {
          resolve = r;
        }),
      { persistenceLayer: persistence, config },
    );

    const first = slow({ orderId: "order-3" });
    await vi.waitFor(() => expect(persistence.store.size).toBe(1));

    await expect(slow({ orderId: "order-3" })).rejects.toThrow(IdempotencyConflictError);

    resolve();
    await first;
  });

  it("deletes the record when the function throws, so a retry runs", async () => {
    const handler = vi.fn().mockRejectedValueOnce(new Error("fail")).mockResolvedValueOnce("ok");
    const idempotentFn = makeIdempotent(handler, { persistenceLayer: persistence, config });

    await expect(idempotentFn({ orderId: "order-4" })).rejects.toThrow("fail");
    expect(persistence.store.size).toBe(0);

    await expect(idempotentFn({ orderId: "order-4" })).resolves.toBe("ok");
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("uses a nested dot-notation path to extract the idempotency key", async () => {
    const handler = vi.fn().mockResolvedValue("ok");
    const idempotentFn = makeIdempotent(handler, {
      persistenceLayer: persistence,
      config: new IdempotencyConfig({ eventKeyPath: "body.order.id" }),
    });

    await idempotentFn({ body: { order: { id: "a" } } });
    await idempotentFn({ body: { order: { id: "a" } } });
    await idempotentFn({ body: { order: { id: "b" } } });

    expect(handler).toHaveBeenCalledTimes(2);
    expect([...persistence.store.keys()]).toEqual([await hashPayload("a"), await hashPayload("b")]);
  });

  it("stores COMPLETED status with the result after successful execution", async () => {
    const idempotentFn = makeIdempotent(async () => ({ paymentId: "p-1" }), {
      persistenceLayer: persistence,
      config,
    });

    await idempotentFn({ orderId: "order-5" });

    expect(onlyRecord(persistence)).toMatchObject({ status: "COMPLETED", result: { paymentId: "p-1" } });
  });

  it("runs the function again once expiresAfterSeconds has passed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const handler = vi.fn().mockResolvedValue("ok");
    const idempotentFn = makeIdempotent(handler, { persistenceLayer: persistence, config });

    await idempotentFn({ orderId: "order-6" });
    expect(onlyRecord(persistence).expiresAt).toBe(1_000_000 + 60_000);

    vi.setSystemTime(1_000_000 + 59_999);
    await idempotentFn({ orderId: "order-6" });
    expect(handler).toHaveBeenCalledTimes(1);

    vi.setSystemTime(1_000_000 + 60_000);
    await idempotentFn({ orderId: "order-6" });
    expect(handler).toHaveBeenCalledTimes(2);
  });

  describe("payload validation", () => {
    const validating = new IdempotencyConfig({ eventKeyPath: "orderId", payloadValidationEnabled: true });

    it("is off by default", () => {
      expect(new IdempotencyConfig({ eventKeyPath: "id" }).payloadValidationEnabled).toBe(false);
    });

    it("returns the stored result to a redelivered queue message with the default config", async () => {
      // A workerd queue Message carries `attempts` as an own enumerable property, so it changes
      // between deliveries of the same message.
      const handler = vi.fn(async (_message: { id: string; attempts: number; body: unknown }) => "done");
      const idempotentFn = makeIdempotent(handler, {
        persistenceLayer: persistence,
        config: new IdempotencyConfig({ eventKeyPath: "id" }),
      });

      await idempotentFn({ id: "msg-1", attempts: 1, body: { orderId: "o-1" } });
      await expect(idempotentFn({ id: "msg-1", attempts: 2, body: { orderId: "o-1" } })).resolves.toBe("done");
      expect(handler).toHaveBeenCalledOnce();
    });

    it("rejects a retry whose payload differs from the first call with IdempotencyPayloadMismatchError", async () => {
      const handler = vi.fn(async (event: { orderId: string; amount: number }) => ({ charged: event.amount }));
      const idempotentFn = makeIdempotent(handler, {
        persistenceLayer: persistence,
        config: new IdempotencyConfig({ eventKeyPath: "orderId", payloadValidationEnabled: true }),
      });

      await idempotentFn({ orderId: "order-7", amount: 100 });
      const retry = idempotentFn({ orderId: "order-7", amount: 999 });

      await expect(retry).rejects.toBeInstanceOf(IdempotencyPayloadMismatchError);
      await expect(retry).rejects.toMatchObject({ name: "IdempotencyPayloadMismatchError" });
      expect(handler).toHaveBeenCalledOnce();
    });

    it("answers a different payload with a conflict while the first call is still in progress", async () => {
      let resolve!: () => void;
      const idempotentFn = makeIdempotent(
        () =>
          new Promise<void>((r) => {
            resolve = r;
          }),
        { persistenceLayer: persistence, config: validating },
      );

      const first = idempotentFn({ orderId: "order-8", amount: 1 });
      await vi.waitFor(() => expect(persistence.store.size).toBe(1));

      // Retrying later gets the mismatch, once the first call has completed.
      await expect(idempotentFn({ orderId: "order-8", amount: 2 })).rejects.toBeInstanceOf(IdempotencyConflictError);

      resolve();
      await first;
      await expect(idempotentFn({ orderId: "order-8", amount: 2 })).rejects.toBeInstanceOf(
        IdempotencyPayloadMismatchError,
      );
    });

    it("answers an IN_PROGRESS record from 0.x, hashed without sorted keys, with a conflict", async () => {
      const key = await hashPayload("order-19");
      persistence.store.set(key, {
        idempotencyKey: key,
        status: "IN_PROGRESS",
        expiresAt: Date.now() + 60_000,
        payloadHash: await hashPayload(JSON.stringify({ orderId: "order-19", amount: 1, meta: { b: 2, a: 1 } })),
      });
      const idempotentFn = makeIdempotent(async () => "ok", { persistenceLayer: persistence, config: validating });

      await expect(idempotentFn({ orderId: "order-19", amount: 1, meta: { b: 2, a: 1 } })).rejects.toBeInstanceOf(
        IdempotencyConflictError,
      );
    });

    it("accepts the same payload with keys in a different order", async () => {
      const handler = vi.fn().mockResolvedValue("ok");
      const idempotentFn = makeIdempotent(handler, { persistenceLayer: persistence, config: validating });

      await idempotentFn({ orderId: "order-9", amount: 1, meta: { a: 1, b: 2 } });
      await expect(idempotentFn({ meta: { b: 2, a: 1 }, amount: 1, orderId: "order-9" })).resolves.toBe("ok");
      expect(handler).toHaveBeenCalledOnce();
    });

    it("keeps the payload hash on the COMPLETED record", async () => {
      const idempotentFn = makeIdempotent(async () => "ok", { persistenceLayer: persistence, config: validating });

      await idempotentFn({ orderId: "order-10" });

      expect(onlyRecord(persistence).payloadHash).toMatch(/^[0-9a-f]{64}$/);
    });

    it("does not compare when the stored record has no payload hash", async () => {
      // Records written before 1.0, or while validation was off, have no hash.
      const key = await hashPayload("order-11");
      persistence.store.set(key, {
        idempotencyKey: key,
        status: "COMPLETED",
        expiresAt: Date.now() + 60_000,
        result: "stored",
      });
      const handler = vi.fn().mockResolvedValue("fresh");
      const idempotentFn = makeIdempotent(handler, { persistenceLayer: persistence, config: validating });

      await expect(idempotentFn({ orderId: "order-11", anything: true })).resolves.toBe("stored");
      expect(handler).not.toHaveBeenCalled();
    });

    it("returns the first result for a different payload when validation is off", async () => {
      const idempotentFn = makeIdempotent(async (event: { orderId: string; n: number }) => event.n, {
        persistenceLayer: persistence,
        config: new IdempotencyConfig({ eventKeyPath: "orderId", payloadValidationEnabled: false }),
      });

      await idempotentFn({ orderId: "order-12", n: 1 });

      await expect(idempotentFn({ orderId: "order-12", n: 2 })).resolves.toBe(1);
      expect(onlyRecord(persistence).payloadHash).toBeUndefined();
    });
  });

  describe("in-progress lifetime", () => {
    it("writes the IN_PROGRESS record with inProgressExpiresAfterSeconds, then the result with expiresAfterSeconds", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(2_000_000);
      const seen: Array<IdempotencyRecord> = [];
      const idempotentFn = makeIdempotent(
        async () => {
          seen.push(onlyRecord(persistence));
          vi.setSystemTime(2_005_000);
          return "ok";
        },
        {
          persistenceLayer: persistence,
          config: new IdempotencyConfig({
            eventKeyPath: "orderId",
            expiresAfterSeconds: 3600,
            inProgressExpiresAfterSeconds: 30,
          }),
        },
      );

      await idempotentFn({ orderId: "order-13" });

      expect(seen[0]).toMatchObject({ status: "IN_PROGRESS", expiresAt: 2_000_000 + 30_000 });
      expect(onlyRecord(persistence)).toMatchObject({ status: "COMPLETED", expiresAt: 2_005_000 + 3_600_000 });
    });

    it("lets a retry run once an IN_PROGRESS record outlives inProgressExpiresAfterSeconds", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(3_000_000);
      const crashed = makeIdempotent(() => new Promise<string>(() => {}), {
        persistenceLayer: persistence,
        config: new IdempotencyConfig({ eventKeyPath: "orderId", expiresAfterSeconds: 3600 }),
      });
      // The first invocation never settles, as when the Worker is killed mid-handler.
      void crashed({ orderId: "order-14" });
      await vi.waitFor(() => expect(persistence.store.size).toBe(1));
      // vi.waitFor advances fake timers while it polls, so read the claim time back.
      const claimedAt = onlyRecord(persistence).expiresAt - 60_000;

      const retry = makeIdempotent(async () => "ran", {
        persistenceLayer: persistence,
        config: new IdempotencyConfig({ eventKeyPath: "orderId", expiresAfterSeconds: 3600 }),
      });

      vi.setSystemTime(claimedAt + 59_999);
      await expect(retry({ orderId: "order-14" })).rejects.toThrow(IdempotencyConflictError);

      vi.setSystemTime(claimedAt + 60_000);
      await expect(retry({ orderId: "order-14" })).resolves.toBe("ran");
    });
  });

  it("returns undefined from the store instead of running again when the function returned nothing", async () => {
    const handler = vi.fn(async (_event: { orderId: string }) => {});
    const idempotentFn = makeIdempotent(handler, { persistenceLayer: persistence, config });

    await idempotentFn({ orderId: "order-15" });
    await expect(idempotentFn({ orderId: "order-15" })).resolves.toBeUndefined();

    expect(handler).toHaveBeenCalledOnce();
  });

  it("treats a record the layer returns after its expiry as absent", async () => {
    const key = await hashPayload("order-16");
    const stale: IdempotencyRecord = {
      idempotencyKey: key,
      status: "COMPLETED",
      expiresAt: Date.now() - 1,
      result: "stale",
    };
    // A custom layer that forgets to filter expired records.
    const layer = makeMemoryLayer();
    layer.getRecord = async () => stale;
    layer.store.set(key, stale);

    await expect(
      makeIdempotent(async () => "fresh", { persistenceLayer: layer, config })({ orderId: "order-16" }),
    ).resolves.toBe("fresh");
  });

  describe("storage failures after the function ran", () => {
    it("returns the result and keeps the IN_PROGRESS record when updateRecord fails for the result and the completion record", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const statuses: Array<string> = [];
      persistence.updateRecord = async (record) => {
        statuses.push(record.status);
        throw new Error("storage down");
      };
      const handler = vi.fn().mockResolvedValue("charged");
      const idempotentFn = makeIdempotent(handler, { persistenceLayer: persistence, config });

      await expect(idempotentFn({ orderId: "order-17" })).resolves.toBe("charged");

      // The function ran, so the lock must stay until it expires: a retry gets a conflict, not a second run.
      expect(onlyRecord(persistence).status).toBe("IN_PROGRESS");
      await expect(idempotentFn({ orderId: "order-17" })).rejects.toThrow(IdempotencyConflictError);
      expect(handler).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledOnce();
      expect(statuses).toEqual(["COMPLETED", "COMPLETED", "COMPLETED_WITHOUT_RESULT"]);
    });

    it("stores a completion record without the result when only the result write fails", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const update = persistence.updateRecord.bind(persistence);
      persistence.updateRecord = async (record, claimExpiresAt) => {
        if (record.status === "COMPLETED") {
          throw new Error("too big");
        }
        return update(record, claimExpiresAt);
      };
      const handler = vi.fn().mockResolvedValue("charged");
      const idempotentFn = makeIdempotent(handler, { persistenceLayer: persistence, config });

      await expect(idempotentFn({ orderId: "order-20" })).resolves.toBe("charged");

      expect(onlyRecord(persistence)).toMatchObject({ status: "COMPLETED_WITHOUT_RESULT", result: undefined });
      const retry = idempotentFn({ orderId: "order-20" });
      await expect(retry).rejects.toBeInstanceOf(IdempotencyResultNotStoredError);
      await expect(retry).rejects.toMatchObject({ summary: undefined });
      expect(handler).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledOnce();
    });

    it("checks the payload before answering with IdempotencyResultNotStoredError", async () => {
      const key = await hashPayload("order-21");
      persistence.store.set(key, {
        idempotencyKey: key,
        status: "COMPLETED_WITHOUT_RESULT",
        expiresAt: Date.now() + 60_000,
        payloadHash: await hashPayload(JSON.stringify({ amount: 1, orderId: "order-21" })),
      });
      const idempotentFn = makeIdempotent(async () => "ok", {
        persistenceLayer: persistence,
        config: new IdempotencyConfig({ eventKeyPath: "orderId", payloadValidationEnabled: true }),
      });

      await expect(idempotentFn({ orderId: "order-21", amount: 2 })).rejects.toBeInstanceOf(
        IdempotencyPayloadMismatchError,
      );
      await expect(idempotentFn({ orderId: "order-21", amount: 1 })).rejects.toBeInstanceOf(
        IdempotencyResultNotStoredError,
      );
    });

    it("rethrows the function's error when deleteRecord also fails", async () => {
      persistence.deleteRecord = async () => {
        throw new Error("storage down");
      };
      const idempotentFn = makeIdempotent(
        async () => {
          throw new Error("handler failed");
        },
        { persistenceLayer: persistence, config },
      );

      await expect(idempotentFn({ orderId: "order-18" })).rejects.toThrow("handler failed");
    });
  });

  describe("idempotency key", () => {
    it("keeps keys from object values distinct", async () => {
      const handler = vi.fn(async (event: { id: { tenant: string; order: string } }) => event.id.order);
      const idempotentFn = makeIdempotent(handler, {
        persistenceLayer: persistence,
        config: new IdempotencyConfig({ eventKeyPath: "id", payloadValidationEnabled: false }),
      });

      await expect(idempotentFn({ id: { tenant: "t", order: "1" } })).resolves.toBe("1");
      await expect(idempotentFn({ id: { tenant: "t", order: "2" } })).resolves.toBe("2");
      expect(handler).toHaveBeenCalledTimes(2);
    });

    it("throws without running the function when the key path is missing", async () => {
      const handler = vi.fn();
      const idempotentFn = makeIdempotent(handler, { persistenceLayer: persistence, config });

      await expect(idempotentFn({ other: "x" })).rejects.toBeInstanceOf(IdempotencyInvalidEventError);
      await expect(idempotentFn({ other: "x" })).rejects.toThrow(/orderId/);
      expect(handler).not.toHaveBeenCalled();
      expect(persistence.store.size).toBe(0);
    });

    it("throws without running the function when the key is an empty string", async () => {
      const handler = vi.fn();
      const idempotentFn = makeIdempotent(handler, { persistenceLayer: persistence, config });

      await expect(idempotentFn({ orderId: "" })).rejects.toThrow(/orderId/);
      expect(handler).not.toHaveBeenCalled();
    });

    it.each([
      ["a BigInt in the key", { orderId: { n: 1n } }, false],
      ["a BigInt in the event, with validation on", { orderId: "o", amount: 1n }, true],
      [
        "a cycle in the event, with validation on",
        (() => {
          const event: Record<string, unknown> = { orderId: "o" };
          event["self"] = event;
          return event;
        })(),
        true,
      ],
    ])("throws IdempotencyInvalidEventError before claiming for %s", async (_label, event, validate) => {
      const handler = vi.fn();
      const idempotentFn = makeIdempotent(handler, {
        persistenceLayer: persistence,
        config: new IdempotencyConfig({ eventKeyPath: "orderId", payloadValidationEnabled: validate }),
      });

      await expect(idempotentFn(event)).rejects.toBeInstanceOf(IdempotencyInvalidEventError);
      expect(handler).not.toHaveBeenCalled();
      expect(persistence.store.size).toBe(0);
    });

    it("does not read inherited properties", async () => {
      const handler = vi.fn();
      const idempotentFn = makeIdempotent(handler, {
        persistenceLayer: persistence,
        config: new IdempotencyConfig({ eventKeyPath: "constructor" }),
      });

      await expect(idempotentFn({})).rejects.toThrow(/constructor/);
      expect(handler).not.toHaveBeenCalled();
    });
  });
});
