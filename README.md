# Workers Powertools

A developer toolkit for observability and reliability best practices for Cloudflare Workers, inspired by [Powertools for AWS Lambda](https://docs.powertools.aws.dev/lambda/typescript/latest/).

## Packages

### Core

| Package                                                     | Description                                                                                                             | npm                                     |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| [`@workers-powertools/logger`](./packages/logger)           | Request-scoped wide-event logger: one JSON line per request with route, status, duration and the handler's outcome | `npm i @workers-powertools/logger`      |
| [`@workers-powertools/metrics`](./packages/metrics)         | Named business metrics via Cloudflare Pipelines with per-call dimensions, correlation IDs, and non-blocking flush       | `npm i @workers-powertools/metrics`     |
| [`@workers-powertools/idempotency`](./packages/idempotency) | Exactly-once execution with pluggable persistence (KV, D1) for webhooks, queue consumers, and payment flows             | `npm i @workers-powertools/idempotency` |
| [`@workers-powertools/commons`](./packages/commons)         | Shared types and helpers used by the metrics package                                                                    | `npm i @workers-powertools/commons`     |

### Framework Adapters

| Package                                                           | Description                                                                                          | npm                                        |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| [`@workers-powertools/hono`](./packages/hono)                     | Hono middleware for logger, metrics, and idempotency — one package for all Hono integrations | `npm i @workers-powertools/hono`           |

## Removed packages

These packages are no longer part of Workers Powertools.

- `@workers-powertools/tracer`: use native Workers custom spans. Call `tracing.enterSpan()` from `cloudflare:workers`. See [custom spans](https://developers.cloudflare.com/workers/observability/traces/custom-spans/).
- `@workers-powertools/agents`: use the Agents SDK's built-in observability. See [diagnostics channels](https://developers.cloudflare.com/agents/runtime/observability/diagnostics-channels/).
- `@workers-powertools/astro` and `@workers-powertools/tanstack-start`: there is no replacement in this repository.

## Quick Start

### Logger

Create one logger per request. Level methods record calls; `emit()` writes one JSON line for the whole request. See the [logger README](./packages/logger) for every option.

```typescript
import { createLogger } from "@workers-powertools/logger";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const log = createLogger({ service: "checkout-api", request, env, ctx });
    let response: Response | undefined;
    try {
      log.setRoute("/checkout");
      log.set({ user: { id: 42, plan: "pro" }, cart: { items: 3, total: 9999 } });
      const result = await processCheckout(request);
      log.set({ payment: { method: "card", status: result.status } });
      response = Response.json(result);
      return response;
    } catch (error) {
      log.error("Checkout failed", {
        error,
        why: "The payment provider timed out",
        fix: "Retry; check the provider status page if it keeps failing",
      });
      response = new Response("Internal Error", { status: 500 });
      return response;
    } finally {
      log.emit({ status: response?.status });
    }
  },
};
```

Output for a successful request:

```json
{"level":"info","message":"POST /checkout","timestamp":"2026-12-15T12:00:00.000Z","service":"checkout-api","requestId":"8f2a1c3b9d4e5f60-ORD","method":"POST","path":"/checkout","route":"/checkout","status":200,"durationMs":42,"user":{"id":42,"plan":"pro"},"cart":{"items":3,"total":9999},"payment":{"method":"card","status":"success"}}
```

`POWERTOOLS_LOG_LEVEL` in `env` sets the level floor, and `POWERTOOLS_SERVICE_NAME` sets `service` when the option is not passed. With Hono, `injectLogger` creates and emits the logger for you; see [With Hono](#with-hono).

### Metrics

#### Buffered mode — Worker fetch handlers

The default. Metrics are queued and written together after the response is sent, so they never add latency to the request. Dimensions are passed per-metric to avoid concurrency hazards in shared-isolate environments.

```typescript
import { Metrics, MetricUnit, PipelinesBackend } from "@workers-powertools/metrics";

const metrics = new Metrics({
  namespace: "ecommerce",
  serviceName: "orders",
  defaultDimensions: { environment: "production" },
});

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    metrics.setBackend(new PipelinesBackend({ binding: env.METRICS_PIPELINE }));

    const start = Date.now();
    const result = await processOrder(request);

    metrics.addMetric("orderLatency", MetricUnit.Milliseconds, Date.now() - start, {
      endpoint: "/orders",
    });
    metrics.addMetric("orderValue", MetricUnit.None, result.total, {
      endpoint: "/orders",
    });

    // Non-blocking — writes happen after the response is returned
    ctx.waitUntil(metrics.flush());
    return new Response(JSON.stringify(result));
  },
};
```

#### `flushSync()` — Durable Object RPC methods without ExecutionContext

When `this.ctx` is not available, call `flushSync()` directly — the backend's `writeSync()` method handles async delivery internally.

```typescript
import { DurableObject } from "cloudflare:workers";
import { Metrics, MetricUnit, PipelinesBackend } from "@workers-powertools/metrics";

const metrics = new Metrics({ namespace: "slide-builder", serviceName: "api" });

export class SlideBuilder extends DurableObject {
  async generateSlides(prompt: string, correlationId: string) {
    metrics.setBackend(new PipelinesBackend({ binding: this.env.METRICS_PIPELINE }));
    metrics.setCorrelationId(correlationId);

    metrics.addMetric("slidesGenerated", MetricUnit.Count, 1, {
      prompt_length: String(prompt.length),
    });

    const result = await buildSlides(prompt);

    metrics.addMetric("slideCount", MetricUnit.None, result.slides.length, {
      prompt_length: String(prompt.length),
    });

    // Option A: if this.ctx is available
    this.ctx.waitUntil(metrics.flush());

    // Option B: if ctx is not available
    metrics.flushSync();

    return result;
  }
}
```

#### `autoFlush: true` — alarm handlers and queue consumers

When there is no `ExecutionContext` at all (scheduled alarms, queue callbacks in some configurations), set `autoFlush: true`. Each metric is written immediately on `addMetric()` — no explicit flush call needed, ever.

```typescript
import { DurableObject } from "cloudflare:workers";
import { Metrics, MetricUnit, PipelinesBackend } from "@workers-powertools/metrics";

const metrics = new Metrics({
  namespace: "slide-builder",
  serviceName: "api",
  autoFlush: true,
});

export class SlideBuilder extends DurableObject {
  async alarm() {
    metrics.setBackend(new PipelinesBackend({ binding: this.env.METRICS_PIPELINE }));
    metrics.addMetric("alarmFired", MetricUnit.Count, 1); // written immediately
    await runScheduledCleanup();
    metrics.addMetric("cleanupComplete", MetricUnit.Count, 1); // written immediately
    // No flush() call needed
  }
}
```

> **Which mode to use:**
> | Context | Mode | Call |
> |---|---|---|
> | Worker fetch handler | Buffered (default) | `ctx.waitUntil(metrics.flush())` |
> | DO RPC with `this.ctx` available | Buffered | `this.ctx.waitUntil(metrics.flush())` |
> | DO RPC without ctx | Buffered | `metrics.flushSync()` |
> | DO alarm / queue consumer | Auto-flush | `autoFlush: true`, no flush call needed |

### Idempotency

```typescript
import { makeIdempotent, IdempotencyConfig } from "@workers-powertools/idempotency";
import { KVPersistenceLayer } from "@workers-powertools/idempotency/kv";

// KVPersistenceLayer is initialised lazily — env bindings are only
// available inside the fetch handler, not at module scope.
let persistenceLayer: KVPersistenceLayer | undefined;

const config = new IdempotencyConfig({
  eventKeyPath: "orderId",
  expiresAfterSeconds: 3600,
});

const processPayment = makeIdempotent(
  async (event: { orderId: string; amount: number }) => {
    const result = await chargeCustomer(event);
    return { paymentId: result.id, status: "success" };
  },
  {
    get persistenceLayer() {
      if (!persistenceLayer) throw new Error("persistenceLayer not initialised");
      return persistenceLayer;
    },
    config,
  },
);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    // Initialise once per isolate on first request.
    persistenceLayer ??= new KVPersistenceLayer({ binding: env.IDEMPOTENCY_KV });

    const event = (await request.json()) as { orderId: string; amount: number };
    const result = await processPayment(event);
    return Response.json(result);
  },
};
```

### With Hono

```typescript
import { Hono } from "hono";
import { Metrics } from "@workers-powertools/metrics";
import { PipelinesBackend } from "@workers-powertools/metrics/pipelines";
import type { PipelineBinding } from "@workers-powertools/metrics/pipelines";
import {
  injectLogger,
  injectMetrics,
  injectIdempotency,
  type LoggerVariables,
} from "@workers-powertools/hono";
import { IdempotencyConfig } from "@workers-powertools/idempotency";
import { KVPersistenceLayer } from "@workers-powertools/idempotency/kv";

const metrics = new Metrics({ namespace: "my-api", serviceName: "my-api" });

// Lazily initialised on first request (env bindings unavailable at module scope).
let persistenceLayer: KVPersistenceLayer | undefined;
const idempotencyConfig = new IdempotencyConfig({
  eventKeyPath: "$",
  expiresAfterSeconds: 3600,
});

const app = new Hono<{ Bindings: Env; Variables: LoggerVariables }>();

// One logger per request as c.var.log, emitted once after the handler with
// route, status and durationMs. POWERTOOLS_LOG_LEVEL in env sets the floor.
app.use(injectLogger({ service: "my-api" }));
app.use(
  injectMetrics(metrics, {
    backendFactory: (env) =>
      new PipelinesBackend({ binding: env.METRICS_PIPELINE as PipelineBinding }),
  }),
);

app.get("/hello", (c) => {
  c.var.log.set({ greeting: "hello" });
  return c.json({ message: "hello" });
});

// The handler decides the outcome. A 200 response can still be a warning.
app.post("/items/:id/archive", async (c) => {
  const id = c.req.param("id");
  c.var.log.set({ item: { id } });
  if (!(await findItem(id))) {
    c.var.log.warn("Item not archived: not found");
    return c.json({ archived: false });
  }
  return c.json({ archived: true });
});

// Idempotency is applied per-route, not globally, since only
// state-mutating endpoints need it. The thin wrapper initialises
// the persistence layer from c.env on the first request.
app.post(
  "/orders",
  async (c, next) => {
    persistenceLayer ??= new KVPersistenceLayer({ binding: c.env.IDEMPOTENCY_KV });
    return injectIdempotency({ persistenceLayer, config: idempotencyConfig })(c, next);
  },
  async (c) => {
    const body = await c.req.json<{ orderId: string }>();
    c.var.log.set({ order: { id: body.orderId } });
    // Handler only runs once per unique Idempotency-Key header value.
    return c.json({ orderId: body.orderId, status: "created" }, 201);
  },
);

export default app;
```

## Testing the API

The examples expose a simple Items API. Once deployed, use these curl commands to exercise each endpoint and observe the log output in the Cloudflare Observability dashboard.

```bash
# List all items (empty on first deploy)
curl https://YOUR_WORKER.workers.dev/items

# Create an item
curl -X POST https://YOUR_WORKER.workers.dev/items \
  -H "Content-Type: application/json" \
  -d '{"name": "My First Deck"}'

# Create with an idempotency key — safe to retry, will not create duplicates
curl -X POST https://YOUR_WORKER.workers.dev/items \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: deck-001" \
  -d '{"name": "Idempotent Deck"}'

# Replay the same request — returns the stored response without re-executing
curl -X POST https://YOUR_WORKER.workers.dev/items \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: deck-001" \
  -d '{"name": "Idempotent Deck"}'

# Get a specific item by ID (use an id from a create response)
curl https://YOUR_WORKER.workers.dev/items/REPLACE_WITH_ID

# Get a non-existent item — returns 404
curl https://YOUR_WORKER.workers.dev/items/does-not-exist

# Create a few items then list them all
curl -X POST https://YOUR_WORKER.workers.dev/items \
  -H "Content-Type: application/json" \
  -d '{"name": "Deck A"}' && \
curl -X POST https://YOUR_WORKER.workers.dev/items \
  -H "Content-Type: application/json" \
  -d '{"name": "Deck B"}' && \
curl https://YOUR_WORKER.workers.dev/items

# hono-worker only: archive a missing item. HTTP 200, but the event is a warning.
curl -X POST https://YOUR_WORKER.workers.dev/items/does-not-exist/archive

# hono-worker only: a handler that throws. HTTP 500 and an error event.
curl https://YOUR_WORKER.workers.dev/boom
```

**What to watch for in the Observability dashboard:**

- Each request writes one log line. It carries the `requestId`, the route template (`"route":"/items/:id"`), the `status`, `durationMs` and whatever the handler added with `log.set()`.
- The idempotency replay (same `Idempotency-Key`) returns the stored response without running the handler again. Its line has no `item` field and no `"Item created"` message, because the handler did not run.
- The 404 lookup writes a line with `"level":"warn"` and `"message":"Item not found"`. Query `level = "warn"` to find every missing-item lookup.
- In the hono-worker, `POST /items/does-not-exist/archive` returns 200 but writes `"level":"warn"`, because the handler recorded a warning. `GET /boom` writes `"level":"error"` with an `error` object holding the name, message and stack.

## Querying your data

Workers Powertools writes one structured JSON line per request to Workers Logs. These lines come from the hono-worker example under `wrangler dev` (stack trimmed):

```json
{"level":"info","message":"GET /items","timestamp":"2026-12-15T15:50:54.729Z","service":"hono-worker","requestId":"demo-success","method":"GET","path":"/items","route":"/items","status":200,"durationMs":0,"items":{"count":0}}
{"level":"warn","message":"Item not archived: not found","timestamp":"2026-12-15T15:50:54.745Z","service":"hono-worker","requestId":"demo-warn","method":"POST","path":"/items/does-not-exist/archive","route":"/items/:id/archive","status":200,"durationMs":0,"item":{"id":"does-not-exist"}}
{"level":"error","message":"Simulated failure","timestamp":"2026-12-15T15:50:54.762Z","service":"hono-worker","requestId":"demo-error","method":"GET","path":"/boom","route":"/boom","status":500,"durationMs":1,"error":{"name":"Error","message":"Simulated failure","stack":"Error: Simulated failure\n    at …"}}
```

When the runtime exposes `ctx.tracing`, each line also has a `traceId` that matches the invocation's trace. Timing inside a request belongs in native [custom spans](https://developers.cloudflare.com/workers/observability/traces/custom-spans/), not in extra log lines.

There are three tiers of tooling to make use of this data, in increasing order of setup effort.

---

### Tier 1: Workers Observability Dashboard

**Zero setup. Works today. 7-day retention.**

Workers Logs (GA) automatically ingests, indexes, and stores every structured JSON field you emit. Since you already have `observability.enabled: true` in your `wrangler.jsonc`, your data is already there.

**Enable it** (one change if not already done):

```jsonc
// wrangler.jsonc
{
  "observability": {
    "enabled": true,
    "logs": { "head_sampling_rate": 1 },
    "traces": { "enabled": true }, // also enables auto-tracing of fetch + bindings
  },
}
```

**Navigate to your data:**

`Cloudflare Dashboard → Workers & Pages → your Worker → Observability`

Or the account-wide view across all Workers: `Workers & Pages → Observability`

#### Views

**Invocations** groups the log output of one request. With one wide event per request, an invocation holds that request's line plus any runtime output, such as uncaught exceptions.

**Events** is a chronological stream of individual log lines across all invocations. Use it to spot patterns across requests.

**Traces** (requires `observability.traces.enabled: true`) is a waterfall of the runtime's automatic spans (handler invocation, outbound fetch calls, KV/R2/DO binding operations) and any custom spans you create.

#### Query Language

The search bar accepts free text (searches all fields) or structured queries with autocomplete. Queries sync with the visual Query Builder sidebar so you can build with either.

**Useful queries for Workers Powertools output:**

```
# Find all errors
level = "error"

# Find one request
requestId = "demo-error"

# Slow requests on one route
route = "/items/:id" AND durationMs > 200

# Business warnings on successful responses
level = "warn" AND status = 200

# Filter by service (useful in multi-worker accounts)
service = "hono-worker" AND level = "error"
```

Operators: `=`, `!=`, `>`, `>=`, `<`, `<=` and `:` (contains). Functions: `contains(field, value)`, `startsWith(field, prefix)`, `regex(field, pattern)` and `exists(field)`. Combine conditions with `AND`, `OR` and `NOT`. See the [query language announcement](https://developers.cloudflare.com/changelog/post/2026-02-24-observability-query-language/).

#### Visualizations

Build charts directly in the Observability tab using the Query Builder:

- **Error rate over time**: filter `level = "error"`, chart count over time
- **Latency by route**: group by `route`, visualize p50/p95/p99 of `durationMs`
- **Status mix by route**: group by `route` and `status`, count events
- **Top slow routes**: group by `route`, sort by `durationMs` descending

Charts are shareable. Generate a URL to send a specific query or visualization to a teammate.

#### REST API

All Workers Logs data is queryable via the [Cloudflare API](https://developers.cloudflare.com/api/resources/workers/subresources/observability/). Three endpoints:

```bash
# List all indexed field keys
GET /accounts/{account_id}/workers/observability/keys

# Run a structured query
POST /accounts/{account_id}/workers/observability/query
{
  "query": "service = \"hono-worker\" AND level = \"error\"",
  "timeRange": { "from": "2026-04-14T00:00:00Z", "to": "2026-04-14T23:59:59Z" },
  "limit": 100
}

# List unique values for a field (for building filter UIs)
GET /accounts/{account_id}/workers/observability/values?key=route
```

Useful for building internal dashboards, alerting pipelines, or automated incident reports.

---

### Tier 2: OTLP Export to an Observability Platform

**~15 minutes setup. Better trace waterfall UI. Longer retention. Recommended for production.**

Workers exports OpenTelemetry-compatible traces and logs to any OTLP/HTTP endpoint. Add to `wrangler.jsonc`:

```jsonc
{
  "observability": {
    "enabled": true,
    "traces": {
      "enabled": true,
      "exporters": [
        {
          "type": "otlp/http",
          "endpoint": "https://api.honeycomb.io", // or your platform
          "headers": { "x-honeycomb-team": "YOUR_API_KEY" },
        },
      ],
    },
  },
}
```

**Platform recommendations:**

| Platform                                             | Best for                                                                     | Free tier             |
| ---------------------------------------------------- | ---------------------------------------------------------------------------- | --------------------- |
| [Honeycomb](https://honeycomb.io)                    | Wide event querying, BubbleUp anomaly detection, best DX for structured logs | 20M events/month      |
| [Axiom](https://axiom.co)                            | Fast ingestion, excellent Workers integration, low cost at scale             | 500GB/month           |
| [Grafana Cloud](https://grafana.com/products/cloud/) | Full OSS stack (Loki + Tempo + Grafana), self-hostable                       | 50GB logs/month       |
| [Sentry](https://sentry.io)                          | Error tracking + performance in one tool                                     | 5K transactions/month |

With an OTLP destination you get a proper trace waterfall showing:

- Platform auto-spans (handler, outbound fetch, KV, R2, DO) from Workers runtime
- The `traceId` on each log line, which joins the line to its trace

---

### Tier 3: LogPush → R2 for Long-Term Retention

**~30 minutes setup. Unlimited retention. For compliance, billing, and trend analysis.**

Workers Logs retains 7 days. For longer-term storage, set up a LogPush job to R2 (one-click in the Cloudflare dashboard: `Logs → Create a Logpush job → Workers trace events → R2`).

Once in R2, query with:

```bash
# R2 SQL (serverless, Cloudflare-native)
SELECT message, route, status, durationMs
FROM read_parquet('r2://your-bucket/workers-logs/*.parquet')
WHERE level = 'error'
  AND timestamp > NOW() - INTERVAL '30' DAY

# DuckDB locally (download R2 files first)
duckdb -c "SELECT route, AVG(durationMs), COUNT(*)
           FROM 'workers-logs/*.json'
           GROUP BY route ORDER BY 2 DESC"
```

Useful for: monthly error rate reports, billing analytics keyed on business events, capacity planning from request volume trends.

---

## Development

### Prerequisites

- Node.js >= 20
- pnpm >= 10

### Setup

```bash
pnpm install
```

### Commands

```bash
pnpm build        # Build all packages (via Turborepo)
pnpm test         # Run tests across all packages
pnpm lint         # Lint all packages
pnpm format       # Format source files with Prettier
pnpm format:check # Check formatting without writing
pnpm typecheck    # Run TypeScript type checking
pnpm clean        # Remove all build artifacts
```

### Project Structure

```
workers-powertools/
├── packages/
│   ├── commons/           # Shared types, correlation ID, CF properties
│   ├── logger/            # Request-scoped wide-event logger
│   ├── metrics/           # Analytics Engine metrics
│   ├── idempotency/       # Exactly-once execution
│   └── hono/              # Hono middleware adapters (logger, metrics, idempotency)
├── examples/
│   ├── vanilla-worker/    # Plain Workers example (no framework)
│   └── hono-worker/       # Hono example with middleware adapters
├── turbo.json             # Turborepo task config
├── pnpm-workspace.yaml    # pnpm workspace definition
├── tsconfig.base.json     # Shared TypeScript config
├── eslint.config.mjs      # ESLint flat config
└── vitest.workspace.ts    # Vitest workspace config
```

### Adding a Changeset

When making changes that should result in a version bump:

```bash
pnpm changeset
```

Follow the prompts to describe the change and select affected packages.

## License

MIT
