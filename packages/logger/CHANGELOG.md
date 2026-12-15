# @workers-powertools/logger

## 1.0.0

### Major Changes

- 6883974: Replace the logger with a request-scoped wide-event logger.

  `createLogger({ request, env, ctx, ... })` returns a fresh logger per unit of work. `set()` deep-merges fields, `debug`/`info`/`warn`/`error` record calls without writing, and `emit()` writes one JSON line with the most severe recorded level, `requestId`, `traceId` (from `ctx.tracing`), `route`, `status`, `durationMs` and `requestLogs`. `error()` accepts `why`, `fix` and `link`. The level floor comes from the `level` option or `POWERTOOLS_LOG_LEVEL`; `sampleRate` never drops error events; `request.cf` keys are opt-in. `emit()` never throws: when an event cannot be serialised it writes the core fields plus a `logError` field. Redaction moved to `createRedactor()` in `@workers-powertools/logger/redact`. The `Logger` class, `WideEvent`, `addContext`, `resetContext`, persistent and temporary keys, buffering, debug sampling, `withComponent`, `child`, `withRpcContext` and the `TRACE` and `CRITICAL` levels are removed, and the package no longer depends on `@workers-powertools/commons`.

### Minor Changes

- 926d52b: The logger has a read-only `requestId`, the ID it emits, including the UUID it generates when the request has no header. Pass it to `createMetrics({ requestId: log.requestId })`.

### Patch Changes

- ed462cf: The README now configures Workers with `cloudflare.config.ts` and uses the `cf` CLI instead of Wrangler.

## 0.2.0

### Minor Changes

- Add wide events, deprecate tracer, other fixes

### Patch Changes

- Updated dependencies
  - @workers-powertools/commons@0.2.0

## 0.1.1

### Patch Changes

- Add README to each package with usage examples, API reference, and installation instructions.
- Updated dependencies
  - @workers-powertools/commons@0.1.1

## 0.1.0

### Minor Changes

- Initial release - 0.1.0. Note that this package is highly experimental and subject to change.

### Patch Changes

- Updated dependencies
  - @workers-powertools/commons@0.1.0
