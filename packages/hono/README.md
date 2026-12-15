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

```typescript
// cloudflare.config.ts, in worker.env
POWERTOOLS_SERVICE_NAME: bindings.text("items-api"),
POWERTOOLS_LOG_LEVEL: bindings.text("warn"),
```

These lines come from the [hono-worker example](../../examples/hono-worker) under `cf dev`, with the stack trimmed:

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

Runs the downstream handler once per idempotency key, taken from a request header, and replays the stored response to later requests with the same key. It uses [`makeIdempotent`](../idempotency), so the guarantees and limits there apply here, including the weaker guarantee of the KV layer.

| Option | Default | Description |
| --- | --- | --- |
| `persistenceLayer` | (required) | A D1, KV or custom `PersistenceLayer`. |
| `expiresAfterSeconds` | `3600` | How long a stored response is replayed. |
| `inProgressExpiresAfterSeconds` | `60` | How long a request's claim blocks the key. Set it above the longest time the handler runs; after it, a retry can run the handler alongside the first request. |
| `payloadValidationEnabled` | `true` | Answer 422 when a key is reused with a different method, path, query string or body. |
| `headerName` | `"idempotency-key"` | The request header that carries the key. |
| `config` |  | Deprecated. An `IdempotencyConfig`, as in 0.x; only its two lifetimes are read, and the options above take precedence. Its `payloadValidationEnabled` and `eventKeyPath` are ignored. |

What happens to a request:

- **No header, or an empty one:** the handler runs as if the middleware were not there. Nothing is stored.
- **First request with a key:** the handler runs. A response with a status below 400 is stored: the status, the headers except `Set-Cookie`, and the body, byte for byte. A response of 400 or above, or a thrown error, is not stored and the key is released, so a retry runs the handler again. That includes an error that a custom `onError` turned into a 2xx.
- **Repeat after success:** the stored response is returned and the handler does not run.
- **Repeat while the first is still running:** 409 Conflict with the code `idempotency_in_progress`, whatever the body.
- **Repeat after a response that was not stored:** 409 Conflict with the code `idempotency_response_not_stored`, and the first response's `Location` header if it had one. This happens when the response was too large to store, or when storing it failed twice for another reason, such as a storage outage. The handler does not run again until `expiresAfterSeconds` has passed. The request succeeded, so the client should not treat this as a failure; it can fetch the resource at `Location`.
- **Same key, different request:** with payload validation on (the default), 422 Unprocessable Content with the code `idempotency_request_mismatch` when the method, path, query string or body differs from the first request's.
- **Stored record that cannot be read:** 500 with the code `idempotency_record_unreadable`, and the handler does not run, because it may already have run for this key. The key stays blocked until the record expires or is deleted; see [removing a stored record](../idempotency#removing-a-stored-record). A storage outage is not caught: it reaches your `onError`.

The middleware's own answers are JSON with a human-readable `error` and a machine-readable `code`, for example `{"error": "A request with this idempotency key is already being processed", "code": "idempotency_in_progress"}`. The codes are part of the API and do not change within a major version; the messages may. Branch on `code`:

| Status | `code` | What the client should do |
| --- | --- | --- |
| 409 | `idempotency_in_progress` | Retry later with the same key. |
| 409 | `idempotency_response_not_stored` | Stop retrying: the request succeeded, only its response was not kept. Fetch the resource at `Location` if there is one. |
| 422 | `idempotency_request_mismatch` | Do not retry; send the new request with a new key. |
| 500 | `idempotency_record_unreadable` | Retrying with this key gets the same answer until the record expires or an operator removes it. |

These statuses follow the IETF [Idempotency-Key header draft](https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header), except the 500 and the 409 for a response that was not stored, which the draft does not cover. That 409 has its own code because the draft's 409 means the first request is still running, and replaying the first status with an empty body would look like a complete response. A client that follows the draft retries on any 409, so it must check `code` to stop on `idempotency_response_not_stored`.

Set `expiresAfterSeconds` above the longest time a client, or a webhook sender, keeps retrying one request. A retry that arrives after the record expires runs the handler again.

Things to know:

- Keys are shared by every route that uses the same persistence layer, and by every caller. A client that sends another client's key with the same request gets that client's stored response. Use unguessable keys, such as UUIDs, and give routes or tenants that must not share keys separate persistence layers (a different `keyPrefix` or `tableName`).
- With payload validation on, the middleware reads the request body from a clone of `c.req.raw` to hash it, so the body is buffered in memory. Handlers can still read it any way, including `c.req.raw.json()`.
- The whole response body is buffered to store it. Do not use this middleware on streaming routes.
- The stored body is base64, which adds a third. With D1's 2,000,000-byte row limit that leaves room for a body of about 1.5 MB with its headers; with KV's 25 MiB value limit, about 18 MiB. When the response cannot be stored, it is still returned to the client, and its status and headers are stored without the body, so retries get the `idempotency_response_not_stored` 409 instead of running the handler again. A failed write is tried once more first, but a response whose write fails twice, for any reason including a storage outage, gets the same record, and retries get that 409 until `expiresAfterSeconds` passes even if the response would have fit. Only if the record cannot be written either do retries get the in-progress 409 until `inProgressExpiresAfterSeconds` passes, and then the handler runs again. Keep responses on these routes small, for example an ID and a status, or return the large part from a separate `GET`.
- Responses stored by 0.x are still replayed until they expire, with only their content type.

Apply it per route, to state-changing endpoints only:

```typescript
import { injectIdempotency } from "@workers-powertools/hono";
import { D1PersistenceLayer } from "@workers-powertools/idempotency/d1";

let persistenceLayer: D1PersistenceLayer | undefined;

app.post(
  "/orders",
  async (c, next) => {
    persistenceLayer ??= new D1PersistenceLayer({ binding: c.env.DB });
    return injectIdempotency({ persistenceLayer, inProgressExpiresAfterSeconds: 120 })(c, next);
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
import { D1PersistenceLayer } from "@workers-powertools/idempotency/d1";

const definitions = defineMetrics({
  orderCreated: { unit: MetricUnit.Count, dimensions: ["source"] },
});

let persistenceLayer: D1PersistenceLayer | undefined;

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
    persistenceLayer ??= new D1PersistenceLayer({ binding: c.env.DB });
    return injectIdempotency({ persistenceLayer })(c, next);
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
