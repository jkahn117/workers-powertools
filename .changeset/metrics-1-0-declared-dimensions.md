---
"@workers-powertools/metrics": major
"@workers-powertools/hono": major
---

Metrics 1.0: declared dimensions, one recorder per request, Analytics Engine first.

`@workers-powertools/metrics`: a module-scope `Metrics` instance shared its buffer, correlation ID and `flush()` between overlapping requests, and the Analytics Engine backend placed dimensions by key order, so the same dimension could land in different columns. Declare each metric once with `defineMetrics()` and create a recorder per request with `createMetrics()`. Every data point writes each declared dimension to the same column, `""` for a missing one; an undeclared dimension is ignored with one warning. Analytics Engine keeps the first 250 data points per recorder and warns once with the number dropped. `flush()` never rejects. The package no longer depends on `@workers-powertools/commons`.

Before:

```ts
const metrics = new Metrics({ namespace: "shop", serviceName: "checkout" });
// in fetch
metrics.setBackend(new AnalyticsEngineBackend({ binding: env.METRICS }));
metrics.setCorrelationId(requestId);
metrics.addMetric("orderPlaced", MetricUnit.Count, 1, { region: "eu" });
ctx.waitUntil(metrics.flush());
```

After:

```ts
const definitions = defineMetrics({ orderPlaced: { unit: MetricUnit.Count, dimensions: ["region"] } });
// in fetch
const metrics = createMetrics({
  definitions,
  backend: new AnalyticsEngineBackend({ binding: env.METRICS }),
  namespace: "shop",
  service: "checkout",
  request, // requestId from x-request-id or cf-ray; or pass requestId
});
metrics.add("orderPlaced", 1, { region: "eu" });
ctx.waitUntil(metrics.flush());
```

Removed: the `Metrics` class, `setBackend`, `setCorrelationId`, `addMetric`, `flushSync`, `autoFlush`, the `serviceName` option (now `service`) and `MetricsBackend.writeSync`. `MetricsBackend.write` receives `dimensions` as ordered `[name, value]` pairs and `MetricContext` has `service` and `requestId`. The namespace falls back to `env.POWERTOOLS_METRICS_NAMESPACE` instead of a global. The Analytics Engine layout is `index1` metric name, `blob1` to `blob5` namespace, service, metric, unit and requestId, then the declared dimensions, and `double1` the value; queries written against the old layout need their blob numbers checked. The Pipelines record is unchanged except that `dimensions` now holds every declared dimension; it still names the request ID `correlation_id`. The docs use Basin Pipelines commands (`wrangler basin pipelines ...`) and the `stream` binding key.

`@workers-powertools/hono`: `injectMetrics(metrics, { backendFactory })` becomes `injectMetrics({ definitions, backend })`. It creates the recorder as `c.var.metrics` (type `MetricsVariables<typeof definitions>`), and no longer falls back to `env.METRICS_PIPELINE`.

Before:

```ts
app.use(injectMetrics(metrics, { backendFactory: (env) => new PipelinesBackend({ binding: env.METRICS_PIPELINE }) }));
```

After:

```ts
app.use(injectMetrics({ definitions, backend: (env: Env) => new AnalyticsEngineBackend({ binding: env.METRICS }) }));
app.post("/orders", (c) => {
  c.var.metrics.add("orderPlaced", 1, { region: "eu" });
  return c.json({ ok: true });
});
```

The peer range is now `@workers-powertools/metrics@^1.0.0`.
