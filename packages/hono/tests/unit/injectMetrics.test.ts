import { describe, it, expect, vi, afterEach } from "vite-plus/test";
import { defineMetrics, MetricUnit } from "@workers-powertools/metrics";
import type { MetricContext, MetricEntry, MetricsBackend } from "@workers-powertools/metrics";
import { AnalyticsEngineBackend } from "@workers-powertools/metrics/analytics-engine";
import { Hono } from "hono";
import { injectMetrics } from "../../src/metrics";
import type { MetricsVariables } from "../../src/metrics";

const definitions = defineMetrics({
  itemCreated: { unit: MetricUnit.Count, dimensions: ["source"] },
});

function recordingBackend() {
  const batches: Array<{ entries: ReadonlyArray<MetricEntry>; context: MetricContext }> = [];
  const backend: MetricsBackend & { batches: typeof batches } = {
    batches,
    write(entries, context) {
      batches.push({ entries, context });
    },
  };
  return backend;
}

const dimensionsOf = (entry: MetricEntry | undefined) => Object.fromEntries(entry?.dimensions ?? []);

function makeExecutionCtx() {
  return { waitUntil: vi.fn(), passThroughOnException: vi.fn(), props: {} };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("injectMetrics", () => {
  it("records request_duration and request_count with route, method and status", async () => {
    const backend = recordingBackend();
    const app = new Hono();
    app.use(injectMetrics({ backend: () => backend }));
    app.get("/items/:id", (c) => c.json({ ok: true }));

    await app.request("/items/1");

    const entries = backend.batches[0]?.entries ?? [];
    expect(entries.map((entry) => entry.name)).toEqual(["request_duration", "request_count"]);
    expect(entries[0]?.unit).toBe("Milliseconds");
    expect(dimensionsOf(entries[0])).toEqual({ route: "/items/:id", method: "GET", status: "200" });
    expect(entries[1]?.value).toBe(1);
  });

  it("exposes a per-request recorder as c.var.metrics for the declared metrics", async () => {
    const backend = recordingBackend();
    const app = new Hono<{ Variables: MetricsVariables<typeof definitions> }>();
    app.use(injectMetrics({ definitions, backend: () => backend }));
    app.post("/items", (c) => {
      c.var.metrics.add("itemCreated", 1, { source: "api" });
      return c.json({ ok: true }, 201);
    });

    await app.request("/items", { method: "POST" });

    const entries = backend.batches[0]?.entries ?? [];
    expect(entries.map((entry) => entry.name)).toEqual(["itemCreated", "request_duration", "request_count"]);
    expect(dimensionsOf(entries[0])).toEqual({ source: "api" });
  });

  it("types c.var.metrics from the definitions plus the request metrics", () => {
    const app = new Hono<{ Variables: MetricsVariables<typeof definitions> }>();
    app.get("/", (c) => {
      // @ts-expect-error -- itemDeleted is not declared
      c.var.metrics.add("itemDeleted", 1);
      // @ts-expect-error -- region is not declared for itemCreated
      c.var.metrics.add("itemCreated", 1, { region: "eu" });
      c.var.metrics.add("request_count", 1, { route: "/" });
      return c.text("");
    });
    expect(app.routes).toHaveLength(1);
  });

  it("flushes each overlapping request's own data points with its own requestId", async () => {
    const backend = recordingBackend();
    let releaseSlow!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });

    const app = new Hono<{ Variables: MetricsVariables<typeof definitions> }>();
    app.use(injectMetrics({ definitions, backend: () => backend }));
    app.get("/slow", async (c) => {
      c.var.metrics.add("itemCreated", 1, { source: "slow" });
      await gate;
      return c.text("slow");
    });
    app.get("/fast", (c) => c.text("fast"));

    const slow = app.request("/slow", { headers: { "x-request-id": "req-slow" } });
    await app.request("/fast", { headers: { "x-request-id": "req-fast" } });
    releaseSlow();
    await slow;

    const seen = backend.batches.map(({ entries, context }) => [
      context.requestId,
      entries.map((entry) => `${entry.name}:${dimensionsOf(entry)["source"] ?? dimensionsOf(entry)["route"]}`),
    ]);
    expect(seen).toEqual([
      ["req-fast", ["request_duration:/fast", "request_count:/fast"]],
      ["req-slow", ["itemCreated:slow", "request_duration:/slow", "request_count:/slow"]],
    ]);
  });

  it("passes the flush to ctx.waitUntil when there is an ExecutionContext", async () => {
    const backend = recordingBackend();
    const app = new Hono();
    app.use(injectMetrics({ backend: () => backend }));
    app.get("/hello", (c) => c.text("hi"));

    const ctx = makeExecutionCtx();
    await app.fetch(new Request("http://localhost/hello"), {}, ctx);

    expect(ctx.waitUntil).toHaveBeenCalledOnce();
    await ctx.waitUntil.mock.calls[0]?.[0];
    expect(backend.batches).toHaveLength(1);
  });

  it("builds the backend from c.env and reads POWERTOOLS_* vars from it", async () => {
    const writeDataPoint = vi.fn();
    const env = { METRICS: { writeDataPoint }, POWERTOOLS_SERVICE_NAME: "items", POWERTOOLS_METRICS_NAMESPACE: "shop" };
    const app = new Hono<{ Bindings: typeof env }>();
    app.use(
      injectMetrics({ backend: (bindings: typeof env) => new AnalyticsEngineBackend({ binding: bindings.METRICS }) }),
    );
    app.get("/hello", (c) => c.text("hi"));

    await app.request("/hello", {}, env);

    expect(writeDataPoint).toHaveBeenCalledTimes(2);
    expect(writeDataPoint.mock.calls[0]?.[0]).toMatchObject({
      blobs: ["shop", "items", "request_duration", "Milliseconds", "", "/hello", "GET", "200"],
    });
  });

  it("reports the route whose handler answered, and /* when none did", async () => {
    const backend = recordingBackend();
    const app = new Hono();
    app.use(injectMetrics({ backend: () => backend }));
    app.get("/items/:id", (c) => c.json({ ok: true }));
    app.get("*", (c) => c.text("fallback"));

    await app.request("/items/1");
    await app.request("/elsewhere");

    const routes = backend.batches.map((batch) => dimensionsOf(batch.entries[1])["route"]);
    expect(routes).toEqual(["/items/:id", "/*"]);
  });

  it("reports /* and 404 for an unmatched request", async () => {
    const backend = recordingBackend();
    const app = new Hono();
    app.use(injectMetrics({ backend: () => backend }));
    app.get("/items/:id", (c) => c.json({ ok: true }));

    await app.request("/nope");

    expect(dimensionsOf(backend.batches[0]?.entries[1])).toMatchObject({ route: "/*", status: "404" });
  });

  it("does not break the request when the backend factory throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const app = new Hono();
    app.use(
      injectMetrics({
        backend: () => {
          throw new Error("no binding");
        },
      }),
    );
    app.get("/hello", (c) => c.text("hi"));

    const response = await app.request("/hello");

    expect(response.status).toBe(200);
    expect(warn.mock.calls.map((call) => String(call[0])).join("\n")).toContain("no binding");
  });

  it("does not break the request when the backend fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const app = new Hono();
    app.use(injectMetrics({ backend: () => ({ write: () => Promise.reject(new Error("down")) }) }));
    app.get("/hello", (c) => c.text("hi"));

    const response = await app.request("/hello");

    expect(response.status).toBe(200);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("refuses definitions that reuse the middleware's metric names", () => {
    const clash = defineMetrics({ request_count: { unit: MetricUnit.Count } });
    expect(() => injectMetrics({ definitions: clash, backend: () => recordingBackend() })).toThrow(/request_count/);
  });
});
