# Business metrics on Analytics Engine and Basin Pipelines

Read this before writing, changing or querying a business metric in a Worker.

## Rules for every Analytics Engine metric

1. Write each metric's dimensions in one fixed order, from one function or one declaration. A data point holds up to 20 blobs (strings) and 20 doubles (numbers) as ordered arrays, and queries read them by position as `blob1` to `blob20` and `double1` to `double20`, so a call that orders them differently puts values in the wrong columns and queries return wrong numbers with no error. Add a dimension only at the end, and keep a retired one in its place.
2. Give each layout its own dataset. If two metrics share one, every query filters on `index1` before it reads a blob, because `blob1` means something different for each.
3. Index on the metric name, as the one index a point carries. The index is the sampling key: each index value keeps its own resolution, so a rare metric stays accurate beside a busy one, while a unique index per row, such as a UUID, slows aggregate queries.
4. Keep dimension values to small fixed sets: route templates, enums, plan names. Fields outside the index are sampled with it, so rare values and distinct counts can be lost.
5. Write at most 250 data points per invocation; every `writeDataPoint` call counts. Keep all blobs of a point under 16 KB together and the index under 96 bytes.
6. Weight every count, sum, average and percentile by `_sample_interval`, the number of original points a stored row stands for. Analytics Engine samples on write when one index value receives many points, and again on read for long periods, and the interval varies row by row:

| To compute | Write                                                     |
| ---------- | --------------------------------------------------------- |
| count      | `SUM(_sample_interval)`                                   |
| sum        | `SUM(_sample_interval * double1)`                         |
| average    | `SUM(_sample_interval * double1) / SUM(_sample_interval)` |
| percentile | `quantileExactWeighted(0.95)(double1, _sample_interval)`  |

Other facts:

- `writeDataPoint` returns at once, and the runtime writes in the background.
- The dataset is created on the first write once the binding exists: `METRICS: bindings.analyticsEngineDataset({ name: "shop_metrics" })` under `worker.env` in `cloudflare.config.ts`.
- Data is kept for three months.
- Cloudflare does not bill for Analytics Engine yet. Its published prices are per data point written and per query, with no charge for cardinality or extra fields (Paid: 10 million points a month included, then $0.25 per million).
- Query with the SQL API and a token with Account Analytics Read, or with `cf analytics-engine sql query`.
- With `FORMAT JSON`, the SQL API returns 64-bit integer columns such as `SUM(_sample_interval)` as JSON strings (for example `"items": "3"`), while `Float64` columns are numbers.

Sources: [limits](https://developers.cloudflare.com/analytics/analytics-engine/limits/), [get started](https://developers.cloudflare.com/analytics/analytics-engine/get-started/), [sampling](https://developers.cloudflare.com/analytics/analytics-engine/sampling/), [SQL API](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/), [pricing](https://developers.cloudflare.com/analytics/analytics-engine/pricing/).

## Without a library

One function per metric decides the order of its blobs and doubles:

<!-- source: examples/observability-skill/src/plain-metric.ts -->

```typescript
export function recordOrderPlaced(
  dataset: AnalyticsEngineDataset,
  order: { paymentMethod: string; currency: string; total: number },
): void {
  dataset.writeDataPoint({
    // The sampling key: the metric name, one value per metric.
    indexes: ["orderPlaced"],
    // blob1, blob2: add new dimensions at the end, so existing positions keep their meaning.
    blobs: [order.paymentMethod, order.currency],
    // double1. Count orders with SUM(_sample_interval).
    doubles: [order.total],
  });
}
```

Orders and revenue by payment method over the last day:

```sql
SELECT
  blob1 AS payment_method,
  SUM(_sample_interval) AS orders,
  SUM(_sample_interval * double1) AS revenue
FROM order_metrics
WHERE index1 = 'orderPlaced'
  AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY payment_method
```

## With @workers-powertools/metrics

`defineMetrics` declares each metric's dimensions once, in order, at module scope; TypeScript then rejects an undeclared metric or dimension in `add()`. `createMetrics` makes one recorder per unit of work and keeps its first 250 points. `AnalyticsEngineBackend` writes this layout:

| Column              | Holds                                                                         |
| ------------------- | ----------------------------------------------------------------------------- |
| `index1`            | Metric name                                                                   |
| `blob1`             | Namespace (`POWERTOOLS_METRICS_NAMESPACE`)                                    |
| `blob2`             | Service (`POWERTOOLS_SERVICE_NAME`)                                           |
| `blob3`             | Metric name                                                                   |
| `blob4`             | Unit                                                                          |
| `blob5`             | Request ID, the same as the logger's when you pass `requestId: log.requestId` |
| `blob6` to `blob20` | The declared dimensions, in declared order; `""` for one a call leaves out    |
| `double1`           | The value passed to `add()`                                                   |

So a metric declares at most 15 dimensions. With `orderPlaced` declared as `["paymentMethod", "currency"]`, `paymentMethod` is `blob6` and `currency` is `blob7`:

```sql
SELECT
  blob6 AS payment_method,
  blob7 AS currency,
  SUM(_sample_interval) AS orders
FROM shop_metrics
WHERE index1 = 'orderPlaced'
  AND blob1 = 'shop'
  AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY payment_method, currency
ORDER BY orders DESC
```

Code that records and flushes the metric, in a plain Worker and in Hono: [powertools.md](powertools.md). Leave `injectMetrics`'s `requestMetrics` option at its default, off: it adds request counts and latency, which the platform records.

## Basin Pipelines instead

When step 4 of the skill picks Basin Pipelines: a Pipelines stream's ingress is free, and Pipelines bills per GB processed and delivered to R2 (50 GB of each included on Workers Paid). It needs a stream, a pipeline, a sink and an R2 bucket, and you query the result with Basin SQL. `PipelinesBackend` from `@workers-powertools/metrics` sends one record per data point; its schema and setup commands ship with the package as `schema.json` and `PIPELINES_SETUP.md`.

Sources: [Basin Pipelines](https://developers.cloudflare.com/basin-pipelines/), [Basin Pipelines pricing](https://developers.cloudflare.com/basin-pipelines/platform/pricing/).
