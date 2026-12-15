# @workers-powertools/hono

## 1.0.1

The first 1.0 release of this package. Version 1.0.0 on npm is an unrelated build published by mistake in May 2026 and deprecated; do not install it.

### Major Changes

- 6883974: Hono 1.0 ships one middleware for each of the logger, metrics and idempotency packages: `injectLogger`, `injectMetrics` and `injectIdempotency`.

  `injectLogger(options)` creates one logger per request as `c.var.log` (type `LoggerVariables`) and emits it once after the handler with the template of the route whose handler answered, the response status and `c.error`. It no longer takes a `Logger` instance or the `wideEvent` option. `injectLogger` and `injectMetrics` now work without an `ExecutionContext`, as under `app.request()` (#4), and `injectMetrics` resolves `route` the same way instead of reading the removed `c.req.routePath`. The peer range is now `hono@^4.10.0 || ^5.0.0` and `@workers-powertools/logger@^1.0.0`; on Hono 4 `route` is the last matched route, not the route that answered. The package no longer lists `@workers-powertools/commons` as a peer. Fixes #5.

- 926d52b: Metrics 1.0: declared dimensions, one recorder per request, Analytics Engine first.

  `injectMetrics(metrics, { backendFactory })` becomes `injectMetrics({ definitions, backend })`. It creates the recorder as `c.var.metrics` (type `MetricsVariables<typeof definitions>`), and no longer falls back to `env.METRICS_PIPELINE`. `request_duration` and `request_count` are recorded only with `requestMetrics: true`; then two data points of the backend's limit are kept for them, the request is recorded as status `500` when `next()` throws, and the two names are reserved. `MetricsVariables` no longer types those two names on `c.var.metrics`. Registered after `injectLogger`, `injectMetrics` uses `c.var.log.requestId`, so data points and the log line share one ID. The handler's points are flushed even when `next()` throws, and `c.var.metrics.add()` after the flush is dropped with one warning.

  Before:

  ```ts
  app.use(
    injectMetrics(metrics, {
      backendFactory: (env) =>
        new PipelinesBackend({ binding: env.METRICS_PIPELINE }),
    })
  );
  ```

  After:

  ```ts
  app.use(
    injectMetrics({
      definitions,
      backend: (env: Env) =>
        new AnalyticsEngineBackend({ binding: env.METRICS }),
    })
  );
  app.post("/orders", (c) => {
    c.var.metrics.add("orderPlaced", 1, { region: "eu" });
    return c.json({ ok: true });
  });
  ```

  The peer range is now `@workers-powertools/metrics@^1.0.0`.

- 0081293: Make idempotency correct enough for 1.0.

  Breaking changes:

  - `injectIdempotency` no longer requires `config`. It takes `expiresAfterSeconds`, `inProgressExpiresAfterSeconds` and `payloadValidationEnabled` directly. A `config` is still accepted for its two lifetimes, but its `payloadValidationEnabled` is ignored: the request fingerprint is on unless you pass `payloadValidationEnabled: false` to `injectIdempotency`.
  - With the fingerprint on, `injectIdempotency` reads the request body from a clone of `c.req.raw` to hash it, so the body is buffered in memory. Handlers can still read it any way, including `c.req.raw.json()`.

  Other changes:

  - `injectIdempotency` stores only responses with a status below 400. A 4xx or 5xx response, a thrown error, or an error that `onError` turned into a 2xx releases the key so a retry runs the handler; before, they were stored and replayed.
  - Replays return the stored status, all headers except `Set-Cookie`, and the body byte for byte; before, only the content type was kept, binary bodies were corrupted, and a stored 204 failed with a 500.
  - The middleware's 409, 422 and 500 answers are JSON with an `error` message and a stable `code`: `idempotency_in_progress`, `idempotency_response_not_stored`, `idempotency_request_mismatch` and `idempotency_record_unreadable`. Clients should branch on `code`, and stop retrying on `idempotency_response_not_stored`, because the request succeeded.
  - A key reused with a different method, path, query string or body gets 422; before, the middleware hashed only the key, so validation never caught anything.
  - A stored record or response that cannot be read gets a 500 with its own JSON message and the code `idempotency_record_unreadable`, and the handler does not run. Storage outages still reach `onError`.
  - A response too large to store, or whose write failed twice, is returned to the first request, and its status and headers are stored without the body. Later requests with the key get 409 with the code `idempotency_response_not_stored` and the first response's `Location` header, and the handler does not run again until `expiresAfterSeconds` has passed. Before, retries got the in-progress 409 until `inProgressExpiresAfterSeconds` passed and then ran the handler again.
  - Responses stored by 0.x are still replayed until they expire.
  - The peer range for `@workers-powertools/idempotency` is now `^1.0.0`.

### Patch Changes

- ed462cf: The README now configures Workers with `cloudflare.config.ts` and uses the `cf` CLI instead of Wrangler.

- Updated dependencies [ed462cf]
- Updated dependencies [0081293]
- Updated dependencies [6883974]
- Updated dependencies [926d52b]
  - @workers-powertools/logger@1.0.0
  - @workers-powertools/metrics@1.0.0
  - @workers-powertools/idempotency@1.0.0

## 0.4.0

### Minor Changes

- Wide event middleware support via `wideEvent` option on `injectLogger`
- Added `resetContext()` call before `addContext()` to prevent state leak between requests
- Removed explicit `MiddlewareHandler` return type annotation (now inferred from `createMiddleware`)

### Patch Changes

- Updated dependencies
  - @workers-powertools/commons@0.2.0
  - @workers-powertools/idempotency@0.2.0
  - @workers-powertools/logger@0.2.0
  - @workers-powertools/metrics@0.4.0
  - @workers-powertools/tracer@0.2.0

## 0.3.0

### Minor Changes

- Bug fixes for middleware

## 0.2.2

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

- Updated dependencies
  - @workers-powertools/metrics@0.3.1

## 0.2.1

### Patch Changes

- Updated dependencies [85e8591]
  - @workers-powertools/metrics@0.3.0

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

### Patch Changes

- Updated dependencies [e016fb0]
  - @workers-powertools/metrics@0.2.0

## 0.1.0

### Minor Changes

- Initial release - 0.1.0. Note that this package is highly experimental and subject to change.

### Patch Changes

- Updated dependencies
  - @workers-powertools/commons@0.1.0
  - @workers-powertools/idempotency@0.1.0
  - @workers-powertools/logger@0.1.0
  - @workers-powertools/metrics@0.1.0
  - @workers-powertools/tracer@0.1.0
