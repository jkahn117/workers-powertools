# @workers-powertools/metrics

## 1.0.0

### Major Changes

- 926d52b: Metrics 1.0: declared dimensions, one recorder per request, Analytics Engine first.

  A module-scope `Metrics` instance shared its buffer, correlation ID and `flush()` between overlapping requests, and the Analytics Engine backend placed dimensions by key order, so the same dimension could land in different columns. Declare each metric once with `defineMetrics()` and create a recorder per request with `createMetrics()`. Every data point writes each declared dimension to the same column, `""` for a missing one; an undeclared dimension is ignored with one warning, and only own properties of the dimensions and `defaultDimensions` are read. `defineMetrics()` returns a frozen copy, and `createMetrics()` accepts only that object: with any other, every data point is dropped with one warning. A value that is not a finite number is dropped with one warning per metric. Analytics Engine keeps the first 250 data points per recorder and warns once with the number dropped. The request ID is cut to 128 characters. `flush()` never rejects. The package no longer depends on `@workers-powertools/commons`.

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
  const definitions = defineMetrics({
    orderPlaced: { unit: MetricUnit.Count, dimensions: ["region"] },
  });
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

  Removed: the `Metrics` class, `setBackend`, `setCorrelationId`, `addMetric`, `flushSync`, `autoFlush`, the `serviceName` option (now `service`) and `MetricsBackend.writeSync`. `MetricsBackend.write` receives `dimensions` as ordered `[name, value]` pairs and `MetricContext` has `service` and `requestId`. The namespace falls back to `env.POWERTOOLS_METRICS_NAMESPACE` instead of a global. The Analytics Engine layout is `index1` metric name, `blob1` to `blob5` namespace, service, metric, unit and requestId, then the declared dimensions, and `double1` the value; queries written against the old layout need their blob numbers checked. The Pipelines record is unchanged except that `dimensions` now holds every declared dimension; it still names the request ID `correlation_id`. The docs set up Basin Pipelines with the `cf` CLI and bind the stream by its ID.

### Patch Changes

- ed462cf: The READMEs and the metrics Pipelines guide now configure Workers with `cloudflare.config.ts` and use the `cf` CLI instead of Wrangler. The Basin SQL query in `PIPELINES_SETUP.md` calls the Basin SQL REST API, because `cf` has no command for it, and the guide creates the bucket, stream, sink and pipeline one command at a time, since `cf` has no setup wizard.

  `AnalyticsEngineBackend` and `PipelinesBackend` reword the error they raise when the binding is undefined, which the metrics recorder reports in its `console.warn`: it now names `bindings.analyticsEngineDataset()` or `bindings.pipeline({ streamId })` in `cloudflare.config.ts` instead of the Wrangler configuration keys. Nothing else changes.

## 0.4.0

### Minor Changes

- Add wide events, deprecate tracer, other fixes

### Patch Changes

- Updated dependencies
  - @workers-powertools/commons@0.2.0

## 0.3.1

### Patch Changes

- fix: publish subpath exports that were missing from npm packages

  `@workers-powertools/hono@0.2.1` and `@workers-powertools/metrics@0.3.0` were
  published before the subpath exports were added in the source repo, so the
  published `package.json` `exports` map only contained `"."` and the dist only
  contained `index.*` files.

  **hono** — the following subpaths are now present in the published package:
  - `@workers-powertools/hono/logger`
  - `@workers-powertools/hono/metrics`
  - `@workers-powertools/hono/tracer`
  - `@workers-powertools/hono/idempotency`

  **metrics** — the following subpaths are now present in the published package:
  - `@workers-powertools/metrics/pipelines`
  - `@workers-powertools/metrics/analytics-engine`

  Consumers who were importing from `@workers-powertools/hono` (root) as a
  workaround will continue to work without changes.

## 0.3.0

### Minor Changes

- 85e8591: Nest dimensions under a `dimensions` JSON field instead of spreading them as top-level columns. This keeps the Pipelines stream schema stable when new dimensions are added — no stream recreation needed.

  **Breaking change:** If you previously relied on dimensions as top-level fields in your stream schema, you'll need to either update your schema to use a `dimensions` JSON column, or subclass `PipelinesBackend` to restore the old behavior (see "Custom dimension mapping" in the README).

  Also adds:
  - `schema.json` — reference stream schema shipped with the package
  - `PIPELINES_SETUP.md` — standalone deployment guide for consumers
  - Expanded README with 7-step pipeline setup, R2 SQL query examples, and custom dimension mapping

## 0.2.1

### Patch Changes

- Updated dependencies
  - @workers-powertools/commons@0.1.1

## 0.2.0

### Minor Changes

- e016fb0: Fix dimension leakage, correlationId population, and idempotent backend setup in metrics.

  **Breaking change:** `addDimension()` has been removed. Pass dimensions as the optional fourth
  argument to `addMetric()` instead:

  ```ts
  // Before
  metrics.addDimension("route", "/orders");
  metrics.addMetric("orderLatency", MetricUnit.Milliseconds, 42);

  // After
  metrics.addMetric("orderLatency", MetricUnit.Milliseconds, 42, { route: "/orders" });
  ```

  This eliminates a concurrency hazard where concurrent requests in the same Workers isolate
  could clobber each other's dimensions via the shared `requestDimensions` object.

  **New:** `setCorrelationId(id)` propagates a correlation ID into every flushed record via
  `MetricContext.correlationId`. The ID is cleared automatically after each flush.

  ```ts
  metrics.setCorrelationId(correlationId);
  metrics.addMetric("slidesGenerated", MetricUnit.Count, 1);
  await metrics.flush(); // context includes correlationId
  ```

  **Fix:** `buildContext()` was previously called after `clearEntries()`, causing
  `correlationId` to always be `undefined` in flushed records even when set.

  **Fix:** `setBackend()` is now idempotent — if the new backend wraps the same binding
  reference as the current one, the call is skipped. This avoids unnecessary object
  allocation on every request in the `injectMetrics` Hono middleware.

## 0.1.0

### Minor Changes

- Initial release - 0.1.0. Note that this package is highly experimental and subject to change.

### Patch Changes

- Updated dependencies
  - @workers-powertools/commons@0.1.0
