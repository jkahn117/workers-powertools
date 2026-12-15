import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
import type { Mock } from "vite-plus/test";
import { Hono } from "hono";
import { IdempotencyConfig, IdempotencyConflictError } from "@workers-powertools/idempotency";
import type { IdempotencyRecord, PersistenceLayer } from "@workers-powertools/idempotency";
import { injectIdempotency } from "../../src/idempotency";

function holdsClaim(stored: IdempotencyRecord | undefined, claimExpiresAt: number): boolean {
  return stored?.status === "IN_PROGRESS" && stored.expiresAt === claimExpiresAt;
}

/** In-memory persistence layer that keeps the `PersistenceLayer` contract. */
function makeMemoryLayer(): PersistenceLayer & { store: Map<string, IdempotencyRecord> } {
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

const config = new IdempotencyConfig({ eventKeyPath: "$", expiresAfterSeconds: 3600 });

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
    app.use(injectIdempotency({ persistenceLayer, config }));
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
    expect(handler).toHaveBeenCalledOnce();
  });

  it("returns 422 when the key is reused on a different path", async () => {
    app.post("/orders", (c) => c.json({ order: true }, 201));
    app.post("/orders/refunds", (c) => c.json({ refund: true }, 201));

    await post(app, "/orders", "k12");
    const reuse = await post(app, "/orders/refunds", "k12");

    expect(reuse.status).toBe(422);
  });

  it("replays a different body when payload validation is off", async () => {
    const lenient = new Hono();
    lenient.use(
      injectIdempotency({
        persistenceLayer,
        config: new IdempotencyConfig({ eventKeyPath: "$", payloadValidationEnabled: false }),
      }),
    );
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

  it("uses a custom header name when provided via options", async () => {
    const custom = new Hono();
    custom.use(injectIdempotency({ persistenceLayer, config, headerName: "x-request-id" }));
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
});
