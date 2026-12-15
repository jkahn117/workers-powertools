# @workers-powertools/hono

Hono middleware adapters for all Workers Powertools utilities. One package for using the logger, metrics, and idempotency utilities in a Hono application.

Part of [Workers Powertools](../../README.md) — a developer toolkit for observability and reliability best practices on Cloudflare Workers, inspired by [Powertools for AWS Lambda](https://docs.powertools.aws.dev/lambda/typescript/latest/).

> **Framework adapters** — this is the Hono adapter. The core packages (`logger`, `metrics`, `idempotency`) are framework-agnostic and can be used directly in any Workers project.

## Installation

```bash
pnpm add @workers-powertools/hono
```

If you only want a single adapter surface, subpath exports are available:

```typescript
import { injectLogger } from "@workers-powertools/hono/logger";
import { injectMetrics } from "@workers-powertools/hono/metrics";
import { injectIdempotency } from "@workers-powertools/hono/idempotency";
```

## Middleware

### `injectLogger(options?)`

Creates one [request-scoped logger](../logger) per request, stores it as `c.var.log`, and writes one JSON line when the request finishes. Handlers add fields and decide the outcome. The middleware adds the rest after the handler returns:

- `route`: the template of the route whose handler produced the response, such as `/items/:id`. A later route that also matched but never ran, like an `app.get("*")` fallback, does not count. A middleware that returns early counts as the answering route, so an `app.use("/admin/*")` guard that returns 401 reports `/admin/*`. `route` is left out, and the message falls back to the path, when every route that ran called `next()` (a 404), or when a global `app.use()` middleware (template `/*`) answered.
- `status`: `c.res.status`.
- `c.error`: if the handler threw, the error is recorded with `log.error()`, so the event level is `error`. If the handler already recorded that same error with `c.var.log.error()` and rethrew it, the handler's message, `why`, `fix` and `link` are kept. If a different error was thrown, it becomes the event's message and `error`, and keeps the `why`, `fix` and `link` the handler recorded.

If the handler calls `c.var.log.emit()` itself, the middleware writes nothing more. That includes a handler that calls `emit()` and then throws: its event is already written, so the thrown error is not added to it. It never reads `c.executionCtx` unguarded, so it works under `app.request()` in tests.

With a streaming response (`c.body(stream)`, `streamText()`, `streamSSE()`), the event is written when the handler returns the `Response`, not when the body finishes. `durationMs` leaves out the time spent streaming, and log calls made from inside the stream are ignored, with one `console.warn`.

Options are the [`createLogger` options](../logger#options) except `request`, `env` and `ctx`, which come from the Hono context.

```typescript
import { Hono } from "hono";
import { injectLogger, type LoggerVariables } from "@workers-powertools/hono";

const app = new Hono<{ Bindings: Env; Variables: LoggerVariables }>();
app.use(injectLogger({ service: "items-api" }));

app.post("/items/:id/archive", async (c) => {
  const id = c.req.param("id");
  c.var.log.set({ item: { id } });
  if (!(await findItem(id))) {
    // HTTP 200, but the event is a warning.
    c.var.log.warn("Item not archived: not found");
    return c.json({ archived: false });
  }
  c.var.log.info("Item archived");
  return c.json({ archived: true });
});

app.post("/pay", async (c) => {
  try {
    return c.json(await charge(c));
  } catch (error) {
    c.var.log.error("Payment failed", {
      error,
      why: "The card issuer declined the charge",
      fix: "Ask the customer for another payment method",
    });
    return c.json({ error: "declined" }, 402);
  }
});
```

Set the level floor with `POWERTOOLS_LOG_LEVEL`. With `"warn"`, only requests that recorded a warning or error produce a line:

```jsonc
// wrangler.jsonc
{
  "vars": { "POWERTOOLS_SERVICE_NAME": "items-api", "POWERTOOLS_LOG_LEVEL": "warn" },
}
```

These lines come from the [hono-worker example](../../examples/hono-worker) under `wrangler dev`, with the stack trimmed:

```json
{"level":"info","message":"GET /items","timestamp":"2026-12-15T15:50:54.729Z","service":"hono-worker","requestId":"demo-success","method":"GET","path":"/items","route":"/items","status":200,"durationMs":0,"items":{"count":0}}
{"level":"warn","message":"Item not archived: not found","timestamp":"2026-12-15T15:50:54.745Z","service":"hono-worker","requestId":"demo-warn","method":"POST","path":"/items/does-not-exist/archive","route":"/items/:id/archive","status":200,"durationMs":0,"item":{"id":"does-not-exist"}}
{"level":"error","message":"Simulated failure","timestamp":"2026-12-15T15:50:54.762Z","service":"hono-worker","requestId":"demo-error","method":"GET","path":"/boom","route":"/boom","status":500,"durationMs":1,"error":{"name":"Error","message":"Simulated failure","stack":"Error: Simulated failure\n    at …"}}
```

Hono's default `onError` also prints the thrown error with `console.error`. Set your own `app.onError` if you want only the event line.

### `injectMetrics(options)`

Creates one [metrics recorder](../metrics) per request, stores it as `c.var.metrics`, and flushes it through `ctx.waitUntil()` after the handler. The flush also runs when the handler chain throws, so points the handler already added are written.

Without an `ExecutionContext`, as under `app.request()` in tests, the middleware awaits the flush before it returns. A backend whose `write` never settles then holds the response open. Give a test backend that resolves, or pass an `ExecutionContext` as the fourth argument to `app.request()`.

Options are the [`createMetrics` options](../metrics#api) except `request`, `requestId` and `env`, which come from the Hono context, plus:

- `definitions`: your `defineMetrics` result, passed unchanged.
- `backend`: a function that builds the backend from `c.env` on each request.
- `requestMetrics`: set to `true` to also record `request_duration` (milliseconds) and `request_count` with `route`, `method` and `status`. Off by default. The Workers dashboard already reports request counts and latency per Worker, and `injectLogger` writes `route`, `status` and `durationMs` on every event, so turn this on only if you need per-route counts in your metrics dataset.

With `requestMetrics: true`:

- `route` is resolved as in `injectLogger`: the template of the route whose handler answered. When no handler route answered, it is the constant `/*`, never the raw path, so the dimension stays low-cardinality.
- If the handler chain throws out of `next()`, as Hono 4 does with a thrown value that is not an `Error`, the request is recorded with status `500` and the value is rethrown unchanged.
- Two data points of the backend's limit are kept for the request metrics, so a handler that adds too many cannot push them out. With Analytics Engine, the handler's own points are capped at 248 instead of 250. Backends without a limit, such as `PipelinesBackend`, are not affected. The request metrics are written in a second `write` call.
- `request_duration` and `request_count` are reserved names: declaring either in `definitions` throws when the middleware is created.

The request ID is `c.var.log.requestId` when `injectLogger` is registered before `injectMetrics`, so data points and the log line share it, including the UUID the logger generates when the request has no header. Register them in that order. Otherwise it comes from `x-request-id`, then `cf-ray`, or is `""`. A backend that fails, or a `backend` function that throws, logs a warning and never changes the response.

`c.var.metrics` is for the request. A call to `add()` after the middleware has flushed, for example from a promise the handler did not await, is dropped with one `console.warn`.

```typescript
import { Hono } from "hono";
import { injectMetrics, type MetricsVariables } from "@workers-powertools/hono";
import { AnalyticsEngineBackend, defineMetrics, MetricUnit } from "@workers-powertools/metrics";

const definitions = defineMetrics({
  itemCreated: { unit: MetricUnit.Count, dimensions: ["source"] },
});

const app = new Hono<{ Bindings: Env; Variables: MetricsVariables<typeof definitions> }>();
app.use(
  injectMetrics({
    definitions,
    backend: (env: Env) => new AnalyticsEngineBackend({ binding: env.METRICS }),
  }),
);

app.post("/items", (c) => {
  c.var.metrics.add("itemCreated", 1, { source: "api" });
  return c.json({ ok: true }, 201);
});
```

With `requestMetrics: true`, `request_duration` and `request_count` write `route` to `blob6`, `method` to `blob7` and `status` to `blob8` in Analytics Engine.

### `injectIdempotency(options)`

Checks idempotency before the handler runs. If a completed record exists, returns the stored response. Concurrent duplicates receive 409 Conflict.

Apply per-route to state-mutating endpoints only:

```typescript
import { injectIdempotency } from "@workers-powertools/hono";

app.post(
  "/orders",
  async (c, next) => {
    persistenceLayer ??= new KVPersistenceLayer({ binding: c.env.IDEMPOTENCY_KV });
    return injectIdempotency({ persistenceLayer, config: idempotencyConfig })(c, next);
  },
  async (c) => {
    const body = await c.req.json();
    return c.json({ orderId: body.orderId, status: "created" }, 201);
  },
);
```

## Full example

```typescript
import { Hono } from "hono";
import { AnalyticsEngineBackend, defineMetrics, MetricUnit } from "@workers-powertools/metrics";
import {
  injectLogger,
  injectMetrics,
  injectIdempotency,
  type LoggerVariables,
  type MetricsVariables,
} from "@workers-powertools/hono";
import { IdempotencyConfig } from "@workers-powertools/idempotency";
import { KVPersistenceLayer } from "@workers-powertools/idempotency/kv";

const definitions = defineMetrics({
  orderCreated: { unit: MetricUnit.Count, dimensions: ["source"] },
});

let persistenceLayer: KVPersistenceLayer | undefined;
const idempotencyConfig = new IdempotencyConfig({
  eventKeyPath: "$",
  expiresAfterSeconds: 3600,
});

const app = new Hono<{ Bindings: Env; Variables: LoggerVariables & MetricsVariables<typeof definitions> }>();

// injectLogger first, so injectMetrics uses the logger's requestId.
app.use(injectLogger());
app.use(
  injectMetrics({
    definitions,
    backend: (env: Env) => new AnalyticsEngineBackend({ binding: env.METRICS }),
  }),
);

app.get("/hello", (c) => {
  c.var.log.set({ greeting: "hello" });
  return c.json({ message: "hello" });
});

app.post(
  "/orders",
  async (c, next) => {
    persistenceLayer ??= new KVPersistenceLayer({ binding: c.env.IDEMPOTENCY_KV });
    return injectIdempotency({ persistenceLayer, config: idempotencyConfig })(c, next);
  },
  async (c) => {
    const body = await c.req.json<{ orderId: string }>();
    c.var.log.set({ order: { id: body.orderId } });
    c.var.log.info("Order created");
    c.var.metrics.add("orderCreated", 1, { source: "api" });
    return c.json({ status: "created" }, 201);
  },
);

export default app;
```

## Hono version

The peer range is `hono@^4.10.0 || ^5.0.0`. On Hono 5, `route` is the route whose handler answered. On Hono 4.10 and later 4.x releases it is the last matched route, which is `/*` in an app with a catch-all route. Hono 4 also rethrows a thrown value that is not an `Error` instead of passing it to `onError`; the event is still written, and `injectMetrics` still flushes and, with `requestMetrics: true`, records status `500`. To find the route whose handler answered, the middleware watches `c.req.routeIndex` while the request is dispatched: Hono's compose sets it before each matched route runs, and Hono 5 sets it back when that route's `next()` settles. If the property cannot be watched, or the restore is never seen (Hono 4 does not restore it), the middleware falls back to the last matched route, `routePath(c, -1)` from `hono/route`, and leaves `route` out when that is an `ALL` wildcard. Wrapping the final handler in `every()` from `hono/combine` also sets `routeIndex`, and can make `route` go missing for that route.
