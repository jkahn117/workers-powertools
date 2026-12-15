import { describe, it, expect, vi, afterEach } from "vite-plus/test";
import { defineMetrics, MetricUnit } from "@workers-powertools/metrics";
import type { MetricContext, MetricEntry, MetricsBackend } from "@workers-powertools/metrics";
import { AnalyticsEngineBackend } from "@workers-powertools/metrics/analytics-engine";
import { Hono } from "hono";
import { injectLogger } from "../../src/logger";
import { injectMetrics } from "../../src/metrics";
import type { MetricsVariables } from "../../src/metrics";

const definitions = defineMetrics({
  itemCreated: { unit: MetricUnit.Count, dimensions: ["source"] },
});

function recordingBackend(maxDataPoints?: number) {
  const batches: Array<{ entries: ReadonlyArray<MetricEntry>; context: MetricContext }> = [];
  const backend: MetricsBackend & { batches: typeof batches } = {
    batches,
    maxDataPoints,
    write(entries, context) {
      batches.push({ entries, context });
    },
  };
  return backend;
}

const dimensionsOf = (entry: MetricEntry | undefined) => Object.fromEntries(entry?.dimensions ?? []);
const namesOf = (backend: ReturnType<typeof recordingBackend>) =>
  backend.batches.flatMap((batch) => batch.entries.map((entry) => entry.name));

function makeExecutionCtx() {
  return { waitUntil: vi.fn(), passThroughOnException: vi.fn(), props: {} };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("injectMetrics", () => {
  it("records no request metrics unless requestMetrics is true", async () => {
    const backend = recordingBackend();
    const app = new Hono<{ Variables: MetricsVariables<typeof definitions> }>();
    app.use(injectMetrics({ definitions, backend: () => backend }));
    app.get("/items/:id", (c) => c.json({ ok: true }));
    app.post("/items", (c) => {
      c.var.metrics.add("itemCreated", 1, { source: "api" });
      return c.json({ ok: true }, 201);
    });

    await app.request("/items/1");
    await app.request("/items", { method: "POST" });

    expect(namesOf(backend)).toEqual(["itemCreated"]);
  });

  it("records request_duration and request_count with route, method and status when requestMetrics is true", async () => {
    const backend = recordingBackend();
    const app = new Hono();
    app.use(injectMetrics({ backend: () => backend, requestMetrics: true }));
    app.get("/items/:id", (c) => c.json({ ok: true }));

    await app.request("/items/1");

    const entries = backend.batches.flatMap((batch) => batch.entries);
    expect(entries.map((entry) => entry.name)).toEqual(["request_duration", "request_count"]);
    expect(entries[0]?.unit).toBe("Milliseconds");
    expect(dimensionsOf(entries[0])).toEqual({ route: "/items/:id", method: "GET", status: "200" });
    expect(entries[1]?.value).toBe(1);
  });

  it("exposes a per-request recorder as c.var.metrics for the declared metrics", async () => {
    const backend = recordingBackend();
    const app = new Hono<{ Variables: MetricsVariables<typeof definitions> }>();
    app.use(injectMetrics({ definitions, backend: () => backend, requestMetrics: true }));
    app.post("/items", (c) => {
      c.var.metrics.add("itemCreated", 1, { source: "api" });
      return c.json({ ok: true }, 201);
    });

    await app.request("/items", { method: "POST" });

    expect(namesOf(backend)).toEqual(["itemCreated", "request_duration", "request_count"]);
    expect(dimensionsOf(backend.batches[0]?.entries[0])).toEqual({ source: "api" });
  });

  it("types c.var.metrics from the definitions only", () => {
    const app = new Hono<{ Variables: MetricsVariables<typeof definitions> }>();
    app.get("/", (c) => {
      // @ts-expect-error -- itemDeleted is not declared
      c.var.metrics.add("itemDeleted", 1);
      // @ts-expect-error -- region is not declared for itemCreated
      c.var.metrics.add("itemCreated", 1, { region: "eu" });
      // @ts-expect-error -- the middleware records request_count itself
      c.var.metrics.add("request_count", 1, { route: "/" });
      c.var.metrics.add("itemCreated", 1, { source: "api" });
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
    app.use(injectMetrics({ definitions, backend: () => backend, requestMetrics: true }));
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

    const seen = backend.batches.flatMap(({ entries, context }) =>
      entries.map(
        (entry) =>
          `${context.requestId} ${entry.name}:${dimensionsOf(entry)["source"] ?? dimensionsOf(entry)["route"]}`,
      ),
    );
    expect(seen).toEqual([
      "req-fast request_duration:/fast",
      "req-fast request_count:/fast",
      "req-slow itemCreated:slow",
      "req-slow request_duration:/slow",
      "req-slow request_count:/slow",
    ]);
  });

  it("passes the flush to ctx.waitUntil when there is an ExecutionContext", async () => {
    const backend = recordingBackend();
    const app = new Hono();
    app.use(injectMetrics({ backend: () => backend, requestMetrics: true }));
    app.get("/hello", (c) => c.text("hi"));

    const ctx = makeExecutionCtx();
    await app.fetch(new Request("http://localhost/hello"), {}, ctx);

    expect(ctx.waitUntil).toHaveBeenCalledOnce();
    await ctx.waitUntil.mock.calls[0]?.[0];
    expect(namesOf(backend)).toEqual(["request_duration", "request_count"]);
  });

  it("builds the backend from c.env and reads POWERTOOLS_* vars from it", async () => {
    const writeDataPoint = vi.fn();
    const env = { METRICS: { writeDataPoint }, POWERTOOLS_SERVICE_NAME: "items", POWERTOOLS_METRICS_NAMESPACE: "shop" };
    const app = new Hono<{ Bindings: typeof env }>();
    app.use(
      injectMetrics({
        backend: (bindings: typeof env) => new AnalyticsEngineBackend({ binding: bindings.METRICS }),
        requestMetrics: true,
      }),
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
    app.use(injectMetrics({ backend: () => backend, requestMetrics: true }));
    app.get("/items/:id", (c) => c.json({ ok: true }));
    app.get("*", (c) => c.text("fallback"));

    await app.request("/items/1");
    await app.request("/elsewhere");

    const routes = backend.batches
      .flatMap((batch) => batch.entries)
      .filter((entry) => entry.name === "request_count")
      .map((entry) => dimensionsOf(entry)["route"]);
    expect(routes).toEqual(["/items/:id", "/*"]);
  });

  it("reports /* and 404 for an unmatched request", async () => {
    const backend = recordingBackend();
    const app = new Hono();
    app.use(injectMetrics({ backend: () => backend, requestMetrics: true }));
    app.get("/items/:id", (c) => c.json({ ok: true }));

    await app.request("/nope");

    const count = backend.batches.flatMap((batch) => batch.entries).find((entry) => entry.name === "request_count");
    expect(dimensionsOf(count)).toMatchObject({ route: "/*", status: "404" });
  });

  it("does not break the request when the backend factory throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const app = new Hono();
    app.use(
      injectMetrics({
        backend: () => {
          throw new Error("no binding");
        },
        requestMetrics: true,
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
    app.use(
      injectMetrics({ backend: () => ({ write: () => Promise.reject(new Error("down")) }), requestMetrics: true }),
    );
    app.get("/hello", (c) => c.text("hi"));

    const response = await app.request("/hello");

    expect(response.status).toBe(200);
    expect(warn.mock.calls.map((call) => String(call[0])).join("\n")).toContain("down");
  });

  it("refuses the request metric names only when requestMetrics is true", async () => {
    const clash = defineMetrics({ request_count: { unit: MetricUnit.Count } });
    expect(() =>
      injectMetrics({ definitions: clash, backend: () => recordingBackend(), requestMetrics: true }),
    ).toThrow(/request_count/);

    const backend = recordingBackend();
    const app = new Hono<{ Variables: MetricsVariables<typeof clash> }>();
    app.use(injectMetrics({ definitions: clash, backend: () => backend }));
    app.get("/", (c) => {
      c.var.metrics.add("request_count", 1);
      return c.text("");
    });
    await app.request("/");
    expect(namesOf(backend)).toEqual(["request_count"]);
  });

  it("keeps room for the request metrics when the handler fills the data point limit", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const backend = recordingBackend(250);
    const app = new Hono<{ Variables: MetricsVariables<typeof definitions> }>();
    app.use(injectMetrics({ definitions, backend: () => backend, requestMetrics: true }));
    app.get("/bulk", (c) => {
      for (let index = 0; index < 300; index++) {
        c.var.metrics.add("itemCreated", 1, { source: "bulk" });
      }
      return c.text("ok");
    });

    await app.request("/bulk");

    const names = namesOf(backend);
    expect(names).toHaveLength(250);
    expect(names.filter((name) => name === "itemCreated")).toHaveLength(248);
    expect(names.slice(-2)).toEqual(["request_duration", "request_count"]);
    expect(warn.mock.calls.map((call) => String(call[0])).join("\n")).toContain("Dropped 52 data points");
  });

  it("records a request_duration above zero for a handler that waits", async () => {
    const backend = recordingBackend();
    const app = new Hono();
    app.use(injectMetrics({ backend: () => backend, requestMetrics: true }));
    app.get("/wait", async (c) => {
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      return c.text("done");
    });

    await app.request("/wait");

    const duration = backend.batches
      .flatMap((batch) => batch.entries)
      .find((entry) => entry.name === "request_duration");
    expect(duration?.value).toBeGreaterThan(0);
  });

  it("uses the logger's request ID when injectLogger runs first, and headers otherwise", async () => {
    const lines: Array<string> = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => {
      lines.push(line);
    });
    const backend = recordingBackend();
    const withLogger = new Hono<{ Variables: MetricsVariables<typeof definitions> }>();
    withLogger.use(injectLogger());
    withLogger.use(injectMetrics({ definitions, backend: () => backend }));
    withLogger.get("/", (c) => {
      c.var.metrics.add("itemCreated", 1);
      return c.text("");
    });
    const withoutLogger = new Hono<{ Variables: MetricsVariables<typeof definitions> }>();
    withoutLogger.use(injectMetrics({ definitions, backend: () => backend }));
    withoutLogger.get("/", (c) => {
      c.var.metrics.add("itemCreated", 1);
      return c.text("");
    });

    await withLogger.request("/");
    await withoutLogger.request("/");
    await withoutLogger.request("/", { headers: { "cf-ray": "ray-1" } });

    const loggedId = (JSON.parse(lines[0] ?? "{}") as { requestId?: string }).requestId;
    expect(loggedId).toMatch(/^[0-9a-f-]{36}$/);
    expect(backend.batches.map((batch) => batch.context.requestId)).toEqual([loggedId, "", "ray-1"]);
  });

  it("warns once when c.var.metrics.add is called after the middleware flushed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const backend = recordingBackend();
    let kept: MetricsVariables<typeof definitions>["metrics"] | undefined;
    const app = new Hono<{ Variables: MetricsVariables<typeof definitions> }>();
    app.use(injectMetrics({ definitions, backend: () => backend }));
    app.get("/", (c) => {
      kept = c.var.metrics;
      kept.add("itemCreated", 1, { source: "in-request" });
      return c.text("");
    });

    await app.request("/");
    kept?.add("itemCreated", 1, { source: "late" });
    kept?.add("itemCreated", 1, { source: "late" });
    await kept?.flush();

    expect(backend.batches.flatMap((batch) => batch.entries.map((entry) => dimensionsOf(entry)["source"]))).toEqual([
      "in-request",
    ]);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toContain("after injectMetrics flushed");
  });

  it("flushes the handler's points and records status 500 when next() rejects with a non-Error", async () => {
    const backend = recordingBackend();
    const thrown = "not an Error";
    const app = new Hono<{ Variables: MetricsVariables<typeof definitions> }>();
    app.use(injectMetrics({ definitions, backend: () => backend, requestMetrics: true }));
    app.get("/fail", (c) => {
      c.var.metrics.add("itemCreated", 1, { source: "before-throw" });
      throw new Error("handler failed");
    });
    // Hono 5 hands handler errors to onError; one that throws makes next() reject,
    // as Hono 4 does for a thrown value that is not an Error.
    app.onError(() => {
      throw thrown;
    });

    await expect(app.request("/fail")).rejects.toBe(thrown);

    const entries = backend.batches.flatMap((batch) => batch.entries);
    expect(entries.map((entry) => entry.name)).toEqual(["itemCreated", "request_duration", "request_count"]);
    expect(dimensionsOf(entries[2])).toMatchObject({ method: "GET", status: "500" });
  });

  it("flushes the handler's points when next() rejects and requestMetrics is off", async () => {
    const backend = recordingBackend();
    const app = new Hono<{ Variables: MetricsVariables<typeof definitions> }>();
    app.use(injectMetrics({ definitions, backend: () => backend }));
    app.get("/fail", (c) => {
      c.var.metrics.add("itemCreated", 1, { source: "before-throw" });
      throw new Error("handler failed");
    });
    app.onError(() => {
      throw "not an Error";
    });

    await expect(app.request("/fail")).rejects.toBe("not an Error");

    expect(namesOf(backend)).toEqual(["itemCreated"]);
  });
});
