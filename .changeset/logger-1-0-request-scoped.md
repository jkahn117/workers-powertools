---
"@workers-powertools/logger": major
"@workers-powertools/hono": major
"@workers-powertools/idempotency": patch
---

Replace the logger with a request-scoped wide-event logger.

`@workers-powertools/logger`: `createLogger({ request, env, ctx, ... })` returns a fresh logger per unit of work. `set()` deep-merges fields, `debug`/`info`/`warn`/`error` record calls without writing, and `emit()` writes one JSON line with the most severe recorded level, `requestId`, `traceId` (from `ctx.tracing`), `route`, `status`, `durationMs` and `requestLogs`. `error()` accepts `why`, `fix` and `link`. The level floor comes from the `level` option or `POWERTOOLS_LOG_LEVEL`; `sampleRate` never drops error events; `request.cf` keys are opt-in. `emit()` never throws: when an event cannot be serialised it writes the core fields plus a `logError` field. Redaction moved to `createRedactor()` in `@workers-powertools/logger/redact`. The `Logger` class, `WideEvent`, `addContext`, `resetContext`, persistent and temporary keys, buffering, debug sampling, `withComponent`, `child`, `withRpcContext` and the `TRACE` and `CRITICAL` levels are removed, and the package no longer depends on `@workers-powertools/commons`.

`@workers-powertools/hono`: `injectLogger(options)` creates one logger per request as `c.var.log` (type `LoggerVariables`) and emits it once after the handler with the template of the route whose handler answered, the response status and `c.error`. It no longer takes a `Logger` instance or the `wideEvent` option. `injectLogger` and `injectMetrics` now work without an `ExecutionContext`, as under `app.request()` (#4), and `injectMetrics` resolves `route` the same way instead of reading the removed `c.req.routePath`. The peer range is now `hono@^4.10.0 || ^5.0.0` and `@workers-powertools/logger@^1.0.0`; on Hono 4 `route` is the last matched route, not the route that answered. The package no longer lists `@workers-powertools/commons` as a peer. Fixes #5.

`@workers-powertools/idempotency`: drop the unused `@workers-powertools/commons` dependency.
