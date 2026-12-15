import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { routePath } from "hono/route";
import { injectLogger } from "../../src/logger";
import type { LoggerVariables } from "../../src/logger";

type Event = Record<string, unknown>;

// Hono's default onError also calls console.error with the Error itself.
const isEvent = (line: unknown): line is string => typeof line === "string" && line.startsWith("{");

// A request whose `cf` object carries a few keys, as on Workers.
const withCf = (): Request => {
  const request = new Request("http://localhost/ok");
  Object.defineProperty(request, "cf", {
    value: { colo: "ORD", country: "US", asn: 1 },
  });
  return request;
};

let events: Array<Event>;
let warnings: Array<string>;

beforeEach(() => {
  events = [];
  warnings = [];
  const push = (line: unknown): void => {
    if (isEvent(line)) {
      events.push(JSON.parse(line) as Event);
    }
  };
  vi.spyOn(console, "log").mockImplementation(push);
  vi.spyOn(console, "error").mockImplementation(push);
  vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
    if (isEvent(line)) {
      push(line);
    } else {
      warnings.push(String(line));
    }
  });
});

afterEach(() => vi.restoreAllMocks());

function createApp() {
  const app = new Hono<{ Variables: LoggerVariables }>();
  app.use(injectLogger({ service: "test-api" }));
  return app;
}

function messagesOf(event: Event): Array<Array<string>> {
  return (event["requestLogs"] as Array<{ level: string; message: string }>).map((record) => [
    record.level,
    record.message,
  ]);
}

function onlyEvent(): Event {
  expect(events).toHaveLength(1);
  return events[0]!;
}

describe("injectLogger (Hono middleware)", () => {
  it("keeps overlapping requests apart", async () => {
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let enteredA!: () => void;
    const aEntered = new Promise<void>((resolve) => {
      enteredA = resolve;
    });

    const app = createApp();
    app.get("/a", async (c) => {
      c.var.log.set({ user: { id: "user-a" } });
      c.var.log.warn("A is slow");
      enteredA();
      await gateA;
      c.var.log.set({ cart: { items: 3 } });
      c.var.log.info("A finished");
      return c.json({ ok: true });
    });
    app.get("/b", (c) => {
      c.var.log.set({ user: { id: "user-b" } });
      c.var.log.info("B started");
      c.var.log.info("B is fast");
      return c.json({ ok: true });
    });

    const responseA = app.request("/a", { headers: { "x-request-id": "req-a" } });
    await aEntered;
    await app.request("/b", { headers: { "x-request-id": "req-b" } });
    expect(events).toHaveLength(1);
    releaseA();
    await responseA;

    expect(events).toHaveLength(2);
    const [eventB, eventA] = events as [Event, Event];
    expect(eventB).toMatchObject({
      level: "info",
      message: "B is fast",
      requestId: "req-b",
      route: "/b",
      status: 200,
      user: { id: "user-b" },
    });
    expect(messagesOf(eventB)).toEqual([
      ["info", "B started"],
      ["info", "B is fast"],
    ]);
    expect(eventA).toMatchObject({
      level: "warn",
      message: "A is slow",
      requestId: "req-a",
      route: "/a",
      status: 200,
      user: { id: "user-a" },
      cart: { items: 3 },
    });
    expect(messagesOf(eventA)).toEqual([
      ["warn", "A is slow"],
      ["info", "A finished"],
    ]);
  });

  describe("route", () => {
    it("reports what routePath(c, -1) returns after next()", async () => {
      const seen: Record<string, string> = {};
      const probe: MiddlewareHandler = async (c: Context, next) => {
        await next();
        seen[c.req.path] = routePath(c, -1);
      };
      const app = new Hono();
      app.use(probe);
      app.use("/admin/*", async (c) => c.text("Unauthorized", 401));
      app.get("/items/:id", (c) => c.text("ok"));
      app.get("/admin/users", (c) => c.text("never reached"));

      await app.request("/items/42");
      await app.request("/nope");
      await app.request("/admin/users");
      await app.request("/admin/unknown");

      expect(seen).toEqual({
        "/items/42": "/items/:id",
        "/nope": "/*",
        "/admin/users": "/admin/users",
        "/admin/unknown": "/admin/*",
      });
    });

    it("sets the matched route template and uses it in the default message", async () => {
      const app = createApp();
      app.get("/items/:id", (c) => c.json({ id: c.req.param("id") }));
      await app.request("/items/42");
      expect(onlyEvent()).toMatchObject({
        message: "GET /items/:id",
        method: "GET",
        path: "/items/42",
        route: "/items/:id",
        status: 200,
      });
    });

    it("resolves routes in a mounted sub-app", async () => {
      const api = new Hono<{ Variables: LoggerVariables }>();
      api.get("/users/:id", (c) => c.text("ok"));
      const app = createApp();
      app.route("/api", api);
      await app.request("/api/users/7");
      expect(onlyEvent()).toMatchObject({
        route: "/api/users/:id",
        message: "GET /api/users/:id",
      });
    });

    it("omits route for an unmatched request and falls back to the path", async () => {
      const app = createApp();
      app.get("/items/:id", (c) => c.text("ok"));
      await app.request("/nope");
      const event = onlyEvent();
      expect(event).not.toHaveProperty("route");
      expect(event).toMatchObject({ message: "GET /nope", path: "/nope", status: 404 });
    });

    it("reports the middleware's route when it returns early before a matched handler", async () => {
      const app = createApp();
      app.use("/admin/*", async (c) => c.text("Unauthorized", 401));
      app.get("/admin/users", (c) => c.text("never reached"));
      await app.request("/admin/users");
      await app.request("/admin/unknown");
      expect(events).toHaveLength(2);
      for (const event of events) {
        expect(event).toMatchObject({ route: "/admin/*", status: 401 });
      }
    });

    it("omits route when a global middleware returns early", async () => {
      const app = createApp();
      app.use(async (c) => c.text("Unauthorized", 401));
      app.get("/items/:id", (c) => c.text("never reached"));
      await app.request("/items/1");
      const event = onlyEvent();
      expect(event).not.toHaveProperty("route");
      expect(event).toMatchObject({ message: "GET /items/1", status: 401 });
    });

    it("omits route when a scoped middleware calls next() and nothing answers", async () => {
      const app = createApp();
      app.use("/api/*", async (_c, next) => {
        await next();
      });
      app.get("/api/items/:id", (c) => c.text("ok"));
      await app.request("/api/missing");
      const event = onlyEvent();
      expect(event).not.toHaveProperty("route");
      expect(event).toMatchObject({ message: "GET /api/missing", status: 404 });
    });

    describe("reports the route whose handler answered", () => {
      it("not a later catch-all", async () => {
        const app = createApp();
        app.get("/items/:id", (c) => c.text("item"));
        app.get("*", (c) => c.text("fallback"));
        await app.request("/items/1");
        expect(onlyEvent()).toMatchObject({
          route: "/items/:id",
          message: "GET /items/:id",
        });
      });

      it("not a later, more specific route that never ran", async () => {
        const app = createApp();
        app.get("/users/:id", (c) => c.text("by id"));
        app.get("/users/me", (c) => c.text("never reached"));
        const response = await app.request("/users/me");
        expect(await response.text()).toBe("by id");
        expect(onlyEvent()).toMatchObject({ route: "/users/:id" });
      });

      it("when an app.use('*') is registered after the handler", async () => {
        const app = createApp();
        app.get("/items/:id", (c) => c.text("item"));
        app.use("*", async (_c, next) => {
          await next();
        });
        await app.request("/items/1");
        expect(onlyEvent()).toMatchObject({ route: "/items/:id" });
      });

      it("for app.all() with a wildcard path", async () => {
        const app = createApp();
        app.all("/files/*", (c) => c.text("file"));
        await app.request("/files/a/b.txt");
        expect(onlyEvent()).toMatchObject({ route: "/files/*", status: 200 });
      });

      it("for a sub-app's .all('/*')", async () => {
        const proxy = new Hono();
        proxy.all("/*", (c) => c.text("proxied"));
        const app = createApp();
        app.route("/proxy", proxy);
        await app.request("/proxy/anything", { method: "POST" });
        expect(onlyEvent()).toMatchObject({ route: "/proxy/*", status: 200 });
      });

      it("falls back to the last match, without throwing, when routeIndex cannot be traced", async () => {
        const app = new Hono<{ Variables: LoggerVariables }>();
        // Stands in for Hono internals that differ from 5.x: a fixed property.
        app.use(async (c, next) => {
          Object.defineProperty(c.req, "routeIndex", {
            value: c.req.routeIndex,
            writable: true,
            configurable: false,
          });
          await next();
        });
        app.use(injectLogger({ service: "test-api" }));
        app.get("/items/:id", (c) => c.text("item"));
        app.get("*", (c) => c.text("fallback"));
        const response = await app.request("/items/1");
        expect(response.status).toBe(200);
        // Today's routePath(c, -1) result: the later catch-all.
        expect(onlyEvent()).toMatchObject({ route: "/*" });
      });

      it("after a middleware that called next()", async () => {
        const app = createApp();
        app.use("/items/*", async (_c, next) => {
          await next();
        });
        app.get("/items/:id", (c) => c.text("item"));
        app.get("*", (c) => c.text("fallback"));
        await app.request("/items/1");
        expect(onlyEvent()).toMatchObject({ route: "/items/:id" });
      });
    });
  });

  it("keeps a handler warn on HTTP 200 and records both calls in order", async () => {
    const app = createApp();
    app.post("/items/:id", (c) => {
      c.var.log.warn("Item not saved: not found");
      c.var.log.info("Request finished");
      return c.json({ saved: false });
    });
    await app.request("/items/9", { method: "POST" });
    const event = onlyEvent();
    expect(event).toMatchObject({
      level: "warn",
      message: "Item not saved: not found",
      status: 200,
    });
    expect(
      (event["requestLogs"] as Array<{ level: string; message: string }>).map((record) => [
        record.level,
        record.message,
      ]),
    ).toEqual([
      ["warn", "Item not saved: not found"],
      ["info", "Request finished"],
    ]);
  });

  describe("one completion event", () => {
    it("on success", async () => {
      const app = createApp();
      app.get("/ok", (c) => c.text("ok"));
      await app.request("/ok");
      expect(onlyEvent()).toMatchObject({
        level: "info",
        message: "GET /ok",
        status: 200,
      });
    });

    it("on a handled error", async () => {
      const app = createApp();
      app.get("/pay", (c) => {
        c.var.log.error("Payment failed", {
          why: "Issuer declined the card",
          fix: "Ask for another card",
        });
        return c.json({ error: "declined" }, 402);
      });
      await app.request("/pay");
      expect(onlyEvent()).toMatchObject({
        level: "error",
        message: "Payment failed",
        status: 402,
        error: { why: "Issuer declined the card", fix: "Ask for another card" },
      });
    });

    it("on a thrown error, recording c.error", async () => {
      const app = createApp();
      app.get("/boom", () => {
        throw new TypeError("Database unavailable");
      });
      const response = await app.request("/boom");
      expect(response.status).toBe(500);
      const event = onlyEvent();
      expect(event).toMatchObject({
        level: "error",
        message: "Database unavailable",
        route: "/boom",
        status: 500,
        error: { name: "TypeError", message: "Database unavailable" },
      });
      expect((event["error"] as { stack: string }).stack).toContain("TypeError");
    });

    it("keeps the handler's record when it rethrows the error it recorded", async () => {
      const app = createApp();
      app.get("/pay", (c) => {
        const error = new Error("card_declined");
        c.var.log.error("Payment failed", {
          error,
          why: "Issuer declined the card",
          fix: "Ask for another card",
        });
        throw error;
      });
      await app.request("/pay");
      const event = onlyEvent();
      expect(event).toMatchObject({
        level: "error",
        message: "Payment failed",
        status: 500,
        error: {
          name: "Error",
          message: "card_declined",
          why: "Issuer declined the card",
          fix: "Ask for another card",
        },
      });
      expect(event).not.toHaveProperty("requestLogs");
    });

    it("lets a different thrown error win but keeps the handler's why and fix", async () => {
      const app = createApp();
      app.get("/pay", (c) => {
        c.var.log.error("Payment failed", {
          error: new Error("card_declined"),
          why: "Issuer declined the card",
          fix: "Ask for another card",
          link: "https://runbooks.example.com/payments",
        });
        throw new RangeError("Ledger write failed");
      });
      await app.request("/pay");
      expect(onlyEvent()).toMatchObject({
        level: "error",
        message: "Ledger write failed",
        status: 500,
        error: {
          name: "RangeError",
          message: "Ledger write failed",
          why: "Issuer declined the card",
          fix: "Ask for another card",
          link: "https://runbooks.example.com/payments",
        },
      });
    });

    it("records a thrown error after the handler recorded why and fix without one", async () => {
      const app = createApp();
      app.get("/pay", (c) => {
        c.var.log.error("Payment failed", { why: "Issuer declined the card" });
        throw new Error("Ledger write failed");
      });
      await app.request("/pay");
      expect(onlyEvent()).toMatchObject({
        message: "Ledger write failed",
        error: { message: "Ledger write failed", why: "Issuer declined the card" },
      });
    });

    it("keeps the handler's record when it rethrows a non-Error value it recorded", async () => {
      const app = createApp();
      app.get("/pay", (c) => {
        c.var.log.error("Payment failed", {
          error: "card_declined",
          fix: "Use another card",
        });
        throw "card_declined";
      });
      await app.request("/pay");
      expect(onlyEvent()).toMatchObject({
        message: "Payment failed",
        error: { message: "card_declined", fix: "Use another card" },
      });
    });

    it("on a thrown error handled by a custom onError", async () => {
      const app = createApp();
      app.onError((_error, c) => c.json({ error: "unavailable" }, 503));
      app.get("/boom", () => {
        throw new Error("Upstream timeout");
      });
      await app.request("/boom");
      expect(onlyEvent()).toMatchObject({
        level: "error",
        message: "Upstream timeout",
        status: 503,
      });
    });

    it("when onError itself throws, recording the thrown value", async () => {
      const app = createApp();
      app.onError(() => {
        throw new Error("onError failed");
      });
      app.get("/boom", () => {
        throw new Error("original");
      });
      await expect(app.request("/boom")).rejects.toThrow("onError failed");
      const event = onlyEvent();
      expect(event).toMatchObject({ level: "error", message: "onError failed" });
      expect(event).not.toHaveProperty("status");
    });

    it("on an early return", async () => {
      const app = createApp();
      app.use("/private/*", async (c) => c.text("Forbidden", 403));
      app.get("/private/data", (c) => c.text("never reached"));
      await app.request("/private/data");
      expect(onlyEvent()).toMatchObject({ status: 403 });
    });

    it("after a manual emit in the handler, without a second line or warning", async () => {
      const app = createApp();
      app.get("/manual", (c) => {
        c.var.log.emit({ status: 202, manual: true });
        return c.text("accepted", 202);
      });
      await app.request("/manual");
      expect(onlyEvent()).toMatchObject({ status: 202, manual: true });
      expect(warnings).toEqual([]);
    });
  });

  describe("logging never changes the response", () => {
    it("keeps a 200 when the handler sets a BigInt", async () => {
      const app = createApp();
      app.get("/total", (c) => {
        c.var.log.set({ total: 10n });
        return c.text("ok");
      });
      const response = await app.request("/total");
      expect(response.status).toBe(200);
      expect(onlyEvent()).toMatchObject({
        route: "/total",
        status: 200,
        logError: expect.stringMatching(/^serialise failed: /) as unknown,
      });
    });

    it("keeps a 200 when the handler sets a circular plain object", async () => {
      const app = createApp();
      app.get("/loop", (c) => {
        const node: Record<string, unknown> = { id: 1 };
        node["self"] = node;
        c.var.log.set({ node });
        return c.text("ok");
      });
      const response = await app.request("/loop");
      expect(response.status).toBe(200);
      expect(onlyEvent()).toMatchObject({
        status: 200,
        node: { id: 1, self: "[Circular]" },
      });
    });
  });

  describe("context", () => {
    it("works under app.request() with no ExecutionContext", async () => {
      const app = createApp();
      app.get("/ok", (c) => c.text("ok"));
      const response = await app.request("/ok");
      expect(response.status).toBe(200);
      expect(onlyEvent()).not.toHaveProperty("traceId");
    });

    it("adds traceId from the ExecutionContext's tracing API", async () => {
      const app = createApp();
      app.get("/ok", (c) => c.text("ok"));
      const ctx = {
        waitUntil: () => {},
        passThroughOnException: () => {},
        props: {},
        tracing: {
          getActiveSpan: () => ({
            spanContext: () => ({ traceId: "4bf92f3577b34da6a3ce929d0e0e4736" }),
          }),
        },
      };
      await app.fetch(new Request("http://localhost/ok"), {}, ctx);
      expect(onlyEvent()["traceId"]).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    });

    it("applies POWERTOOLS_LOG_LEVEL and POWERTOOLS_SERVICE_NAME from env", async () => {
      const app = new Hono<{ Variables: LoggerVariables }>();
      app.use(injectLogger());
      app.get("/ok", (c) => {
        c.var.log.info("fine");
        return c.text("ok");
      });
      app.get("/odd", (c) => {
        c.var.log.warn("odd");
        return c.text("ok");
      });
      const env = { POWERTOOLS_LOG_LEVEL: "WARN", POWERTOOLS_SERVICE_NAME: "env-api" };
      await app.request("/ok", {}, env);
      expect(events).toHaveLength(0);
      await app.request("/odd", {}, env);
      expect(onlyEvent()).toMatchObject({ level: "warn", service: "env-api" });
    });

    it("includes request.cf keys only when opted in", async () => {
      const plain = createApp();
      plain.get("/ok", (c) => c.text("ok"));
      await plain.request(withCf());

      const optedIn = new Hono<{ Variables: LoggerVariables }>();
      optedIn.use(injectLogger({ service: "test-api", cf: ["colo"] }));
      optedIn.get("/ok", (c) => c.text("ok"));
      await optedIn.request(withCf());

      expect(events).toHaveLength(2);
      expect(events[0]).not.toHaveProperty("cf");
      expect(events[1]!["cf"]).toEqual({ colo: "ORD" });
    });
  });
});
