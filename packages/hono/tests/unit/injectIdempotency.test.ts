import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import type { Mock } from "vite-plus/test";
import { Hono } from "hono";
import {
  IdempotencyConfig,
  IdempotencyConflictError,
  IdempotencyMalformedRecordError,
} from "@workers-powertools/idempotency";
import type { IdempotencyRecord, PersistenceLayer } from "@workers-powertools/idempotency";
import { injectIdempotency } from "../../src/idempotency";

function holdsClaim(stored: IdempotencyRecord | undefined, claimExpiresAt: number): boolean {
  return stored?.status === "IN_PROGRESS" && stored.expiresAt === claimExpiresAt;
}

/**
 * In-memory persistence layer that keeps the `PersistenceLayer` contract. With `maxRecordBytes`, a
 * write whose record is larger once serialised is rejected before the claim is checked, as D1
 * rejects a value over its row limit whatever the WHERE clause matches.
 */
function makeMemoryLayer(maxRecordBytes = Number.POSITIVE_INFINITY): PersistenceLayer & {
  store: Map<string, IdempotencyRecord>;
} {
  const store = new Map<string, IdempotencyRecord>();
  return {
    store,
    async getRecord(key) {
      const record = store.get(key);
      return record && record.expiresAt > Date.now() ? structuredClone(record) : undefined;
    },
    async putRecord(record) {
      const existing = store.get(record.idempotencyKey);
      if (existing && existing.expiresAt > Date.now()) {
        throw new IdempotencyConflictError(record.idempotencyKey);
      }
      store.set(record.idempotencyKey, structuredClone(record));
    },
    async updateRecord(record, claimExpiresAt) {
      if (JSON.stringify(record).length > maxRecordBytes) {
        throw new Error("D1_ERROR: string or blob too big: SQLITE_TOOBIG");
      }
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

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function post(
  app: Hono,
  path: string,
  key: string | undefined,
  body: string | Uint8Array = "{}",
  header = "idempotency-key",
) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (key !== undefined) {
    headers[header] = key;
  }
  return app.request(path, { method: "POST", headers, body });
}

describe("injectIdempotency (Hono middleware)", () => {
  let persistenceLayer: ReturnType<typeof makeMemoryLayer>;
  let handler: Mock<() => void>;
  let app: Hono;

  beforeEach(() => {
    persistenceLayer = makeMemoryLayer();
    handler = vi.fn<() => void>();
    app = new Hono();
    app.use(injectIdempotency({ persistenceLayer }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("passes through without storing anything when no idempotency-key header is present", async () => {
    app.post("/orders", (c) => {
      handler();
      return c.json({ created: true }, 201);
    });

    expect((await post(app, "/orders", undefined)).status).toBe(201);
    expect((await post(app, "/orders", undefined)).status).toBe(201);

    expect(handler).toHaveBeenCalledTimes(2);
    expect(persistenceLayer.store.size).toBe(0);
  });

  it("returns the cached response on a duplicate request within the TTL", async () => {
    let count = 0;
    app.post("/orders", (c) => c.json({ order: ++count }, 201));

    const first = await post(app, "/orders", "k1");
    const second = await post(app, "/orders", "k1");

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(await second.json()).toEqual({ order: 1 });
  });

  it("replays the stored status, headers and body", async () => {
    app.post("/orders", (c) => {
      c.header("location", "/orders/1");
      c.header("x-request-cost", "3");
      return c.text("created", 201);
    });

    await post(app, "/orders", "k2");
    const replay = await post(app, "/orders", "k2");

    expect(replay.status).toBe(201);
    expect(replay.headers.get("location")).toBe("/orders/1");
    expect(replay.headers.get("x-request-cost")).toBe("3");
    expect(replay.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await replay.text()).toBe("created");
  });

  it("replays a binary body byte for byte", async () => {
    const bytes = new Uint8Array([0, 255, 128, 10, 0xc3, 0x28]);
    app.post("/orders", (c) => c.body(bytes, 200, { "content-type": "application/octet-stream" }));

    await post(app, "/orders", "k3");
    const replay = await post(app, "/orders", "k3");

    expect(new Uint8Array(await replay.arrayBuffer())).toEqual(bytes);
  });

  it("does not replay Set-Cookie", async () => {
    app.post("/orders", (c) => {
      c.header("set-cookie", "session=secret");
      return c.json({ ok: true });
    });

    expect((await post(app, "/orders", "k4")).headers.get("set-cookie")).toBe("session=secret");
    expect((await post(app, "/orders", "k4")).headers.get("set-cookie")).toBeNull();
  });

  it("returns 409 Conflict while an identical request is in progress", async () => {
    let release!: () => void;
    app.post("/orders", async (c) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return c.json({ ok: true });
    });

    const first = post(app, "/orders", "k5");
    await vi.waitFor(() => expect(persistenceLayer.store.size).toBe(1));

    const duplicate = await post(app, "/orders", "k5");
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toEqual({
      error: "A request with this idempotency key is already being processed",
      code: "idempotency_in_progress",
    });

    release();
    expect((await first).status).toBe(200);
  });

  it("stores the response on the first successful execution", async () => {
    app.post("/orders", (c) => c.json({ id: "o-1" }, 201));

    await post(app, "/orders", "k6");

    const [record] = [...persistenceLayer.store.values()];
    expect(record?.status).toBe("COMPLETED");
  });

  it.each([200, 201, 204, 303])("stores a %d response", async (status) => {
    app.post("/orders", (c) => {
      handler();
      if (status === 303) {
        return c.redirect("/orders/1", 303);
      }
      return status === 204 ? c.body(null, 204) : c.body("ok", status as 200);
    });

    await post(app, "/orders", "k7");
    const replay = await post(app, "/orders", "k7");

    expect(replay.status).toBe(status);
    expect(handler).toHaveBeenCalledOnce();
  });

  it.each([400, 404, 409, 422, 429, 500, 503])(
    "does not store a %d response, so a retry runs the handler",
    async (status) => {
      app.post("/orders", (c) => {
        handler();
        return c.json({ error: "nope" }, status as 400);
      });

      expect((await post(app, "/orders", "k8")).status).toBe(status);
      expect((await post(app, "/orders", "k8")).status).toBe(status);

      expect(handler).toHaveBeenCalledTimes(2);
      expect(persistenceLayer.store.size).toBe(0);
    },
  );

  it("does not store the 500 from a thrown error, so a retry runs the handler", async () => {
    let calls = 0;
    app.post("/orders", (c) => {
      if (++calls === 1) {
        throw new Error("database unavailable");
      }
      return c.json({ ok: true }, 201);
    });

    expect((await post(app, "/orders", "k9")).status).toBe(500);
    const retry = await post(app, "/orders", "k9");

    expect(retry.status).toBe(201);
    expect(calls).toBe(2);
  });

  it("does not store a response when onError turned a thrown error into a 2xx", async () => {
    app.onError((_error, c) => c.json({ degraded: true }, 200));
    app.post("/orders", () => {
      handler();
      throw new Error("boom");
    });

    await post(app, "/orders", "k10");
    await post(app, "/orders", "k10");

    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("returns 422 when the key is reused with a different body", async () => {
    app.post("/orders", (c) => {
      handler();
      return c.json({ ok: true }, 201);
    });

    await post(app, "/orders", "k11", JSON.stringify({ amount: 1 }));
    const reuse = await post(app, "/orders", "k11", JSON.stringify({ amount: 2 }));

    expect(reuse.status).toBe(422);
    expect(await reuse.json()).toEqual({
      error: "This idempotency key was already used with a different request",
      code: "idempotency_request_mismatch",
    });
    expect(handler).toHaveBeenCalledOnce();
  });

  it("returns 422 when the key is reused on a different path", async () => {
    app.post("/orders", (c) => c.json({ order: true }, 201));
    app.post("/orders/refunds", (c) => c.json({ refund: true }, 201));

    await post(app, "/orders", "k12");
    const reuse = await post(app, "/orders/refunds", "k12");

    expect(reuse.status).toBe(422);
  });

  it("returns 422 when the key is reused with a different query string", async () => {
    app.post("/orders", (c) => c.json({ ok: true }, 201));

    await post(app, "/orders?amount=1", "k16");
    const reuse = await post(app, "/orders?amount=2", "k16");

    expect(reuse.status).toBe(422);
  });

  it("returns 422 when the key is reused with a different method", async () => {
    app.on(["POST", "PUT"], "/orders", (c) => c.json({ ok: true }, 201));

    await post(app, "/orders", "k17");
    const reuse = await app.request("/orders", {
      method: "PUT",
      headers: { "content-type": "application/json", "idempotency-key": "k17" },
      body: "{}",
    });

    expect(reuse.status).toBe(422);
  });

  it("replays a response stored by 0.x, which kept only the text body and content type", async () => {
    const idempotencyKey = await sha256Hex("legacy");
    persistenceLayer.store.set(idempotencyKey, {
      idempotencyKey,
      status: "COMPLETED",
      expiresAt: Date.now() + 60_000,
      result: { body: '{"order":1}', status: 201, contentType: "application/json" },
    });
    app.post("/orders", (c) => {
      handler();
      return c.json({ order: 2 }, 201);
    });

    const replay = await post(app, "/orders", "legacy");

    expect(replay.status).toBe(201);
    expect(replay.headers.get("content-type")).toBe("application/json");
    expect(await replay.json()).toEqual({ order: 1 });
    expect(handler).not.toHaveBeenCalled();
  });

  it("takes the lifetimes directly, without an IdempotencyConfig", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const seen: Array<number> = [];
    const direct = new Hono();
    direct.use(injectIdempotency({ persistenceLayer, expiresAfterSeconds: 120, inProgressExpiresAfterSeconds: 30 }));
    direct.post("/orders", (c) => {
      seen.push([...persistenceLayer.store.values()][0]!.expiresAt);
      return c.json({ ok: true }, 201);
    });

    await post(direct, "/orders", "k18");

    expect(seen).toEqual([1_000_000 + 30_000]);
    expect([...persistenceLayer.store.values()][0]?.expiresAt).toBe(1_000_000 + 120_000);
  });

  it("still takes the lifetimes from an IdempotencyConfig, and keeps the fingerprint on", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const withConfig = new Hono();
    withConfig.use(
      injectIdempotency({
        persistenceLayer,
        config: new IdempotencyConfig({ eventKeyPath: "$", expiresAfterSeconds: 120 }),
      }),
    );
    withConfig.post("/orders", (c) => c.json({ ok: true }, 201));

    await post(withConfig, "/orders", "k19", JSON.stringify({ amount: 1 }));

    expect([...persistenceLayer.store.values()][0]?.expiresAt).toBe(1_000_000 + 120_000);
    expect((await post(withConfig, "/orders", "k19", JSON.stringify({ amount: 2 }))).status).toBe(422);
  });

  it("leaves c.req.raw readable by the handler", async () => {
    app.post("/orders", async (c) => c.json(await c.req.raw.json(), 201));

    const response = await post(app, "/orders", "k20", JSON.stringify({ amount: 7 }));

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ amount: 7 });
  });

  it("fingerprints a body that an earlier middleware already read", async () => {
    const early = new Hono();
    early.use(async (c, next) => {
      await c.req.json();
      await next();
    });
    early.use(injectIdempotency({ persistenceLayer }));
    early.post("/orders", async (c) => c.json(await c.req.json(), 201));

    expect((await post(early, "/orders", "k21", JSON.stringify({ amount: 1 }))).status).toBe(201);
    expect((await post(early, "/orders", "k21", JSON.stringify({ amount: 2 }))).status).toBe(422);
  });

  it("replays a different body when payload validation is off", async () => {
    const lenient = new Hono();
    lenient.use(injectIdempotency({ persistenceLayer, payloadValidationEnabled: false }));
    lenient.post("/orders", async (c) => c.json(await c.req.json(), 201));

    await post(lenient, "/orders", "k13", JSON.stringify({ amount: 1 }));
    const reuse = await post(lenient, "/orders", "k13", JSON.stringify({ amount: 2 }));

    expect(await reuse.json()).toEqual({ amount: 1 });
  });

  it("leaves the request body readable by the handler", async () => {
    app.post("/orders", async (c) => c.json(await c.req.json<{ amount: number }>(), 201));

    const response = await post(app, "/orders", "k14", JSON.stringify({ amount: 7 }));

    expect(await response.json()).toEqual({ amount: 7 });
  });

  it("answers 500 with its own message, without running the handler, when the stored record is malformed", async () => {
    persistenceLayer.getRecord = async (key) => {
      throw new IdempotencyMalformedRecordError(key);
    };
    app.post("/orders", (c) => {
      handler();
      return c.json({ ok: true }, 201);
    });

    const response = await post(app, "/orders", "k22");

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: "The stored record for this idempotency key cannot be read",
      code: "idempotency_record_unreadable",
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("answers the same 500 when a stored response cannot be rebuilt", async () => {
    const idempotencyKey = await sha256Hex("k23");
    persistenceLayer.store.set(idempotencyKey, {
      idempotencyKey,
      status: "COMPLETED",
      expiresAt: Date.now() + 60_000,
      result: { unexpected: true },
    });
    app.post("/orders", (c) => c.json({ ok: true }, 201));

    const response = await post(app, "/orders", "k23");

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: "The stored record for this idempotency key cannot be read",
      code: "idempotency_record_unreadable",
    });
  });

  it("leaves a storage outage to the app's error handling", async () => {
    persistenceLayer.getRecord = async () => {
      throw new Error("D1_ERROR: network connection lost");
    };
    app.onError((_error, c) => c.text("outage", 503));
    app.post("/orders", (c) => c.json({ ok: true }, 201));

    const response = await post(app, "/orders", "k24");

    expect(response.status).toBe(503);
  });

  it("uses a custom header name when provided via options", async () => {
    const custom = new Hono();
    custom.use(injectIdempotency({ persistenceLayer, headerName: "x-request-id" }));
    custom.post("/orders", (c) => {
      handler();
      return c.json({ ok: true }, 201);
    });

    await post(custom, "/orders", "k15", "{}", "x-request-id");
    await post(custom, "/orders", "k15", "{}", "x-request-id");
    await post(custom, "/orders", "k15", "{}", "idempotency-key");

    // The third request carries only the default header, which this middleware ignores.
    expect(handler).toHaveBeenCalledTimes(2);
  });

  describe("a response too large to store", () => {
    const maxRecordBytes = 10_000;
    const large = "x".repeat(maxRecordBytes);
    const notStored = {
      error: "A request with this idempotency key already completed, but its response was not stored",
      code: "idempotency_response_not_stored",
    };
    let limited: ReturnType<typeof makeMemoryLayer>;
    let limitedApp: Hono;

    beforeEach(() => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      limited = makeMemoryLayer(maxRecordBytes);
      limitedApp = new Hono();
      limitedApp.use(
        injectIdempotency({ persistenceLayer: limited, expiresAfterSeconds: 3600, inProgressExpiresAfterSeconds: 60 }),
      );
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("is returned once, then retries during and after the claim's lifetime get 409 'completed, not stored' without running the handler", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1_000_000);
      limitedApp.post("/orders", (c) => {
        handler();
        c.header("location", "/orders/1");
        c.header("x-request-cost", "3");
        return c.text(large, 201);
      });

      const first = await post(limitedApp, "/orders", "big");
      expect(first.status).toBe(201);
      expect(await first.text()).toBe(large);

      for (const at of [1_000_000 + 1000, 1_000_000 + 61_000, 1_000_000 + 3_599_000]) {
        vi.setSystemTime(at);
        const retry = await post(limitedApp, "/orders", "big");
        expect(retry.status).toBe(409);
        expect(await retry.json()).toEqual(notStored);
        expect(retry.headers.get("location")).toBe("/orders/1");
        expect(retry.headers.get("x-request-cost")).toBeNull();
      }
      expect(handler).toHaveBeenCalledOnce();
    });

    it("stores the status and headers without the body", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1_000_000);
      limitedApp.post("/orders", (c) => {
        c.header("location", "/orders/1");
        c.header("set-cookie", "session=secret");
        return c.text(large, 201);
      });

      await post(limitedApp, "/orders", "big");

      const [record] = [...limited.store.values()];
      expect(record).toMatchObject({ status: "COMPLETED_WITHOUT_RESULT", expiresAt: 1_000_000 + 3_600_000 });
      expect(record?.result).toEqual({
        status: 201,
        headers: [
          ["content-type", "text/plain; charset=UTF-8"],
          ["location", "/orders/1"],
        ],
      });
    });

    it("keeps the claim, as before, when the completion record cannot be stored either", async () => {
      limited.updateRecord = async () => {
        throw new Error("D1_ERROR: network connection lost");
      };
      limitedApp.post("/orders", (c) => {
        handler();
        return c.text(large, 201);
      });

      expect((await post(limitedApp, "/orders", "big")).status).toBe(201);
      const retry = await post(limitedApp, "/orders", "big");

      expect(retry.status).toBe(409);
      expect(await retry.json()).toEqual({
        error: "A request with this idempotency key is already being processed",
        code: "idempotency_in_progress",
      });
      expect([...limited.store.values()][0]?.status).toBe("IN_PROGRESS");
      expect(handler).toHaveBeenCalledOnce();
    });

    it("from a request whose claim was taken over does not replace the newer response", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1_000_000);
      let release!: () => void;
      let calls = 0;
      limitedApp.post("/orders", async (c) => {
        if (++calls === 1) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return c.text(large, 201);
        }
        return c.text("second", 201);
      });

      const slow = post(limitedApp, "/orders", "big");
      await vi.waitFor(() => expect(calls).toBe(1));
      // vi.waitFor can move the faked clock, so read the claim's expiry back.
      vi.setSystemTime([...limited.store.values()][0]!.expiresAt);
      expect(await (await post(limitedApp, "/orders", "big")).text()).toBe("second");

      release();
      expect(await (await slow).text()).toBe(large);

      expect([...limited.store.values()][0]?.status).toBe("COMPLETED");
      const replay = await post(limitedApp, "/orders", "big");
      expect(replay.status).toBe(201);
      expect(await replay.text()).toBe("second");
      expect(calls).toBe(2);
    });

    it("does not change a response under the limit, which is stored and replayed as before", async () => {
      const bytes = new Uint8Array([0, 255, 128, 10, 0xc3, 0x28]);
      limitedApp.post("/orders", (c) => {
        handler();
        c.header("location", "/orders/1");
        return c.body(bytes, 201, { "content-type": "application/octet-stream" });
      });

      await post(limitedApp, "/orders", "small");
      const replay = await post(limitedApp, "/orders", "small");

      expect(replay.status).toBe(201);
      expect(replay.headers.get("location")).toBe("/orders/1");
      expect(new Uint8Array(await replay.arrayBuffer())).toEqual(bytes);
      expect([...limited.store.values()][0]?.status).toBe("COMPLETED");
      expect(handler).toHaveBeenCalledOnce();
    });

    it.each([
      ["no summary", undefined],
      ["a summary in a shape this version does not know", { version: 2, statusCode: "201", headers: "x" }],
    ])("answers a completion record with %s as completed, not stored, not as malformed", async (_label, result) => {
      const idempotencyKey = await sha256Hex("other");
      persistenceLayer.store.set(idempotencyKey, {
        idempotencyKey,
        status: "COMPLETED_WITHOUT_RESULT",
        expiresAt: Date.now() + 60_000,
        result,
      });
      const lenient = new Hono();
      lenient.use(injectIdempotency({ persistenceLayer, payloadValidationEnabled: false }));
      lenient.post("/orders", (c) => {
        handler();
        return c.json({ ok: true }, 201);
      });

      const response = await post(lenient, "/orders", "other");

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual(notStored);
      expect(response.headers.get("location")).toBeNull();
      expect(handler).not.toHaveBeenCalled();
    });
  });
});
