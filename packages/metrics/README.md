# @workers-powertools/metrics

Named business metrics for Cloudflare Workers, such as `orderPlaced`, `paymentFailed` or `deckGenerated`. You declare each metric's unit and dimensions once, create one recorder per request, and flush it after the response. Data points go to Workers Analytics Engine by default, or to a Basin Pipelines stream.

The package has no runtime dependencies and keeps no module-scope state, so two requests running in the same isolate never share data points or a request ID.

Part of [Workers Powertools](../../README.md).

Use it for business events. The Workers platform already reports request count, CPU time, errors and latency per Worker in its metrics dashboard and GraphQL API; do not re-emit those.

## Installation

```bash
pnpm add @workers-powertools/metrics
```

## Usage with Analytics Engine

Add a dataset binding to `cloudflare.config.ts`. Analytics Engine creates the dataset on the first write, so there is nothing to provision.

```typescript
// cloudflare.config.ts
import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    // name, compatibilityDate, entrypoint ...
    env: {
      METRICS: bindings.analyticsEngineDataset({ name: "shop_metrics" }),
      POWERTOOLS_SERVICE_NAME: bindings.text("checkout"),
      POWERTOOLS_METRICS_NAMESPACE: bindings.text("shop"),
    },
  },
});
```

Declare the metrics at module scope, then create a recorder in each request:

```typescript
import { AnalyticsEngineBackend, createMetrics, defineMetrics, MetricUnit } from "@workers-powertools/metrics";

// Declared once. Nothing here changes per request.
const definitions = defineMetrics({
  orderPlaced: { unit: MetricUnit.Count, dimensions: ["paymentMethod", "region"] },
  orderValue: { unit: MetricUnit.None, dimensions: ["paymentMethod", "region"] },
  checkoutLatency: { unit: MetricUnit.Milliseconds, dimensions: ["step"] },
});

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    // One recorder per request.
    const metrics = createMetrics({
      definitions,
      backend: new AnalyticsEngineBackend({ binding: env.METRICS }),
      request,
      env,
    });
    try {
      const order = await placeOrder(request);
      metrics.add("orderPlaced", 1, { paymentMethod: order.paymentMethod, region: order.region });
      metrics.add("orderValue", order.total, { paymentMethod: order.paymentMethod, region: order.region });
      return Response.json(order);
    } finally {
      // Written after the response is sent.
      ctx.waitUntil(metrics.flush());
    }
  },
};
```

`add()` buffers a data point and `flush()` writes the buffer. TypeScript rejects a metric name or a dimension that the definitions do not declare.

For a queue consumer, cron trigger or Durable Object method, leave out `request` and pass `requestId` if you have one. Call `flush()` once the work is done; in a Durable Object, pass it to `this.ctx.waitUntil()`.

### Sharing the request ID with the logger

Without an `x-request-id` or `cf-ray` header, the [logger](../logger) generates a UUID and metrics write `""`. To give both the same ID, create the logger first and pass its ID on:

```typescript
const log = createLogger({ request, env, ctx });
const metrics = createMetrics({ definitions, backend, request, env, requestId: log.requestId });
```

Outside HTTP, pass the same `requestId` to both `createLogger` and `createMetrics`. Under Hono, register `injectLogger` before `injectMetrics` and the middleware does this for you.

## Declared dimensions

Analytics Engine has no named columns. A data point is an ordered list of strings (`blob1` to `blob20`) and numbers (`double1` to `double20`), and queries read them by position. If one call passes `{ paymentMethod, region }` and another passes `{ region, paymentMethod }`, or leaves `paymentMethod` out, the region lands in a different column, and queries that read that column return wrong numbers without an error.

So each metric declares its dimensions once, in a fixed order, and every data point for that metric writes each dimension to the same position:

- A dimension the call leaves out is written as an empty string.
- A dimension the metric does not declare is ignored, with one `console.warn` per recorder. It never shifts the other columns.
- A metric that is not declared is dropped, with one `console.warn` per recorder.
- `defaultDimensions` in `createMetrics` fills declared dimensions that a call leaves out. Metrics that do not declare the key ignore it.
- Only own properties of the dimensions object and of `defaultDimensions` are read, so a dimension named `constructor` or `toString` is `""` when left out.

`defineMetrics` throws when the Worker starts if a metric name is empty or longer than 96 bytes, if a metric declares more than 15 dimensions, or if it declares the same dimension twice. It returns a frozen copy of the declarations. `createMetrics` accepts only an object that `defineMetrics` returned: pass it on unchanged, and do not spread or merge it. With any other object, every data point is dropped, with one `console.warn` per recorder.

Declare each metric name once per dataset. Two declarations of the same name with different dimensions write different values to the same columns under the same `index1`.

The declared order is the column layout of your dataset. To add a dimension, append it to the end of the list. Reordering or removing one changes which column holds which value, and queries over older data then read the wrong column. To retire a dimension, keep its name in place and stop passing it.

### Column layout

| Column | Holds |
| --- | --- |
| `index1` | Metric name. Analytics Engine samples per index value, so a rare metric keeps its own resolution next to a busy one. |
| `blob1` | Namespace (`namespace` option, `POWERTOOLS_METRICS_NAMESPACE`, or `"default_namespace"`) |
| `blob2` | Service (`service` option, `POWERTOOLS_SERVICE_NAME`, or `"service_undefined"`) |
| `blob3` | Metric name |
| `blob4` | Unit, such as `Count` or `Milliseconds` |
| `blob5` | Request ID (`requestId` option, `x-request-id`, `cf-ray`, or `""`), cut to 128 characters. It matches the logger's `requestId` when either header is present, when you pass `log.requestId` as `requestId`, or under Hono when `injectLogger` runs before `injectMetrics`. |
| `blob6` to `blob20` | The metric's declared dimensions, in declared order |
| `double1` | The value passed to `add()` |
| `timestamp` | Set by Analytics Engine when the point is written |

With the definitions above, `orderPlaced` writes `paymentMethod` to `blob6` and `region` to `blob7`, and `checkoutLatency` writes `step` to `blob6`.

### Querying with the SQL API

Query the dataset with the [Analytics Engine SQL API](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/). The token needs the **Account Analytics Read** permission.

Analytics Engine samples busy index values and records how many original points each stored row stands for in `_sample_interval`. Weight every count, sum and average by it. A plain `COUNT()` undercounts.

```bash
curl "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/analytics_engine/sql" \
  --header "Authorization: Bearer $API_TOKEN" \
  --data "
SELECT
  blob6 AS payment_method,
  blob7 AS region,
  SUM(_sample_interval) AS data_points,
  SUM(_sample_interval * double1) AS orders
FROM shop_metrics
WHERE index1 = 'orderPlaced'
  AND blob1 = 'shop'
  AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY payment_method, region
ORDER BY orders DESC
FORMAT JSON"
```

With the `cf` CLI signed in, `cf analytics-engine sql query --body "<SQL>"` sends the same query to the same endpoint.

`SUM(_sample_interval)` counts data points. `SUM(_sample_interval * double1)` sums the values, which is the same thing for a count recorded as `add("orderPlaced", 1)` and the right figure when a call adds more than one. For an average or a percentile:

```sql
SELECT
  blob6 AS step,
  SUM(_sample_interval * double1) / SUM(_sample_interval) AS avg_ms,
  quantileExactWeighted(0.95)(double1, _sample_interval) AS p95_ms
FROM shop_metrics
WHERE index1 = 'checkoutLatency' AND timestamp > NOW() - INTERVAL '7' DAY
GROUP BY step
```

### Analytics Engine limits

- **250 data points per invocation.** `AnalyticsEngineBackend` sets `maxDataPoints` to 250. A recorder keeps the first 250 data points and drops the rest; `flush()` then warns once with the number dropped. The limit is per invocation, so writes your code makes to the same dataset outside this recorder count against it too.
- **Size.** 20 blobs, 20 doubles and one index per data point. All blobs together must stay under 16 KB, and the index under 96 bytes. Keep dimension values short and low in cardinality: route templates, not raw paths.
- **Sampling.** Analytics Engine samples on write when one index value receives many points, and again on read for large queries. Weight queries by `_sample_interval`. Results are statistically accurate, not exact.
- **Retention.** Three months.
- **Pricing.** Cloudflare has published per-point prices but does not bill for Analytics Engine yet. See [pricing](https://developers.cloudflare.com/analytics/analytics-engine/pricing/).

Sources: [limits](https://developers.cloudflare.com/analytics/analytics-engine/limits/), [sampling](https://developers.cloudflare.com/analytics/analytics-engine/sampling/).

## Writes never break a request

`add()` never throws and `flush()` never rejects. When something goes wrong the data point is dropped and the package writes a `console.warn` prefixed `[workers-powertools/metrics]`:

- the backend throws or rejects (the batch is dropped, with the error message);
- `writeDataPoint` throws for some points (`AnalyticsEngineBackend` keeps writing the remaining points, then warns with the number that threw);
- the binding is undefined, or no backend was passed;
- the recorder dropped points over the 250 limit;
- a metric or dimension is not declared;
- the value is not a finite number (`NaN`, `Infinity`, a `BigInt`, a string, `null`, `undefined` or an object), with one warning per metric;
- the definitions did not come from `defineMetrics`.

The package sees only whether `writeDataPoint` throws. What Analytics Engine does with a point over its limits, such as blobs over 16 KB, is not something the package can observe: when the call returns without throwing, no warning is written.

`flush()` writes in the background when you pass it to `ctx.waitUntil()`, so it never delays the response.

## With Hono

`injectMetrics` from [`@workers-powertools/hono`](../hono) creates the recorder for each request as `c.var.metrics` and flushes it after the response. With `requestMetrics: true` it also records `request_duration` and `request_count` with `route`, `method` and `status`:

```typescript
import { Hono } from "hono";
import { injectMetrics, type MetricsVariables } from "@workers-powertools/hono";
import { AnalyticsEngineBackend, defineMetrics, MetricUnit } from "@workers-powertools/metrics";

const definitions = defineMetrics({
  orderPlaced: { unit: MetricUnit.Count, dimensions: ["paymentMethod"] },
});

const app = new Hono<{ Bindings: Env; Variables: MetricsVariables<typeof definitions> }>();
app.use(
  injectMetrics({
    definitions,
    backend: (env: Env) => new AnalyticsEngineBackend({ binding: env.METRICS }),
  }),
);

app.post("/orders", async (c) => {
  c.var.metrics.add("orderPlaced", 1, { paymentMethod: "card" });
  return c.json({ ok: true }, 201);
});
```

## Basin Pipelines

Choose [Basin Pipelines](https://developers.cloudflare.com/basin-pipelines/) when you need exact counts rather than sampled ones, retention beyond three months, or you write well over 10 million data points a month: Analytics Engine's published price is per data point past 10 million, while a stream's ingress is free and Pipelines bills by gigabyte processed and delivered. It costs more setup: a stream, a sink, a pipeline and an R2 bucket with Basin Catalog.

```typescript
import { createMetrics, PipelinesBackend } from "@workers-powertools/metrics";

const metrics = createMetrics({
  definitions,
  backend: new PipelinesBackend({ binding: env.METRICS_STREAM }),
  request,
  env,
});
```

```typescript
// cloudflare.config.ts, in worker.env: streamId is the stream's ID, not the pipeline's name.
METRICS_STREAM: bindings.pipeline({ streamId: "<STREAM_ID>" }),
```

`PipelinesBackend` sends one record per data point and one `send()` per flush. It has no data point limit. The record matches [`schema.json`](./schema.json), which ships with the package:

```jsonc
{
  "namespace": "shop",
  "service": "checkout",
  "metric_name": "orderPlaced",
  "metric_unit": "Count",
  "metric_value": 1,
  "timestamp": "2026-12-15T10:00:00.000Z",
  "correlation_id": "8f2a1c3b9d4e5f60-ORD", // the requestId; left out when there is none
  "dimensions": { "paymentMethod": "card", "region": "" }, // every declared dimension; left out when none are declared
}
```

The field is still named `correlation_id`, as in earlier releases, so existing streams keep working. A stream's schema cannot change after you create it, and the stream accepts but later drops records that do not match it.

[PIPELINES_SETUP.md](./PIPELINES_SETUP.md) has the setup commands, a pipeline that turns the `dimensions` JSON into columns, and a Basin SQL query.

## Writing your own backend

A backend is an object with a `write(entries, context)` method. `flush()` catches anything it throws or rejects with. Each entry's `dimensions` lists every declared dimension as `[name, value]` pairs in declared order.

```typescript
import type { MetricsBackend } from "@workers-powertools/metrics";

const consoleBackend: MetricsBackend = {
  write(entries, context) {
    for (const entry of entries) {
      console.log(JSON.stringify({ ...context, ...entry, dimensions: Object.fromEntries(entry.dimensions) }));
    }
  },
};
```

Set `maxDataPoints` if the destination caps writes per invocation.

## API

| Export | Description |
| --- | --- |
| `defineMetrics(definitions)` | Declares each metric's `unit` and `dimensions`. Returns a frozen copy, typed for `add()`, which is the only kind of object `createMetrics` accepts. Throws on an invalid declaration. |
| `createMetrics(options)` | Returns a recorder for one unit of work. Options: `definitions`, `backend`, `namespace`, `service`, `request`, `requestId`, `env`, `defaultDimensions`. |
| `metrics.add(name, value, dimensions?)` | Buffers one data point. `value` must be a finite number. Never throws. |
| `metrics.flush()` | Writes the buffer. Never rejects. Pass it to `ctx.waitUntil()`. |
| `AnalyticsEngineBackend({ binding })` | Writes to an Analytics Engine dataset. `maxDataPoints` is 250. |
| `PipelinesBackend({ binding })` | Sends to a Basin Pipelines stream. |
| `MetricUnit` | `Count`, `Milliseconds`, `Seconds`, `Bytes`, `Kilobytes`, `Megabytes`, `Percent`, `None`. The unit is a label written with each point; it does not convert values. |

The backends are also exported from `@workers-powertools/metrics/analytics-engine` and `@workers-powertools/metrics/pipelines`.
