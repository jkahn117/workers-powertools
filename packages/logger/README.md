# @workers-powertools/logger

A request-scoped wide-event logger for Cloudflare Workers. You create one logger per unit of work, add fields and an outcome while the work runs, and call `emit()` once to write one JSON line.

The logger keeps no module-scope state, so two requests running in the same isolate cannot see each other's fields, level or request ID. It has no runtime dependencies and the main entry is under 2 KB gzipped.

Part of [Workers Powertools](../../README.md).

## Installation

```bash
pnpm add @workers-powertools/logger
```

## Usage in a fetch handler

```typescript
import { createLogger, type Logger } from "@workers-powertools/logger";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    // One logger per request. Nothing is shared between requests.
    const log = createLogger({ service: "checkout-api", request, env, ctx });
    let response: Response | undefined;
    try {
      response = await getOrder(request, log);
      return response;
    } catch (error) {
      log.error("Order lookup failed", { error });
      response = new Response("Internal Error", { status: 500 });
      return response;
    } finally {
      log.emit({ status: response?.status });
    }
  },
};

async function getOrder(request: Request, log: Logger): Promise<Response> {
  log.setRoute("/orders/:id");
  log.set({ user: { id: 42, plan: "pro" } });

  const order = await loadOrder(request);
  if (!order) {
    // A business outcome: the response is 200, the event is "warn".
    log.warn("Order not found");
    return Response.json({ found: false });
  }

  log.set({ order: { id: order.id, total: order.total } });
  return Response.json(order);
}
```

A request for an unknown order writes one line like this:

```json
{"level":"warn","message":"Order not found","timestamp":"2026-12-15T15:50:54.745Z","service":"checkout-api","requestId":"8f2a1c3b9d4e5f60-ORD","traceId":"4bf92f3577b34da6a3ce929d0e0e4736","method":"GET","path":"/orders/77","route":"/orders/:id","status":200,"durationMs":12,"user":{"id":42,"plan":"pro"}}
```

With Hono, use `injectLogger` from [`@workers-powertools/hono`](../hono), which creates the logger and emits it for you.

## Options

```typescript
createLogger({
  service: "checkout-api", // falls back to env.POWERTOOLS_SERVICE_NAME, then "service_undefined"
  request, // supplies method, path and requestId
  env, // read for POWERTOOLS_LOG_LEVEL and POWERTOOLS_SERVICE_NAME
  ctx, // ExecutionContext; traceId is read from ctx.tracing
  operation: "processBatch", // names a non-HTTP unit of work (queue, cron, Durable Object method)
  requestId: "…", // overrides the header value
  level: "info", // level floor; overrides env
  cf: ["colo", "country"], // request.cf keys to include; none by default
  sampleRate: 1, // 0 to 1
  redact, // (event) => void, see Redaction
});
```

Every option is optional. For a queue consumer or cron trigger, pass `operation` and `env` and leave out `request`:

```typescript
async queue(batch: MessageBatch, env: Env, ctx: ExecutionContext) {
  const log = createLogger({ operation: "processBatch", env, ctx });
  log.set({ batch: { size: batch.messages.length } });
  // ...
  log.emit();
}
```

## Methods

| Method                     | What it does                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------ |
| `set(fields)`              | Deep-merges plain objects into the event. Arrays and other values replace the previous value.    |
| `debug(message, fields?)`  | Recorded only when the floor is `debug`. Never sets the level or message.                         |
| `info(message, fields?)`   | Records an info call.                                                                            |
| `warn(message, fields?)`   | Records a warning. The event level becomes at least `warn`.                                       |
| `error(message, details?)` | Records an error. The event level becomes `error`.                                               |
| `setRoute(route)`          | Sets the route template, such as `/items/:id`.                                                   |
| `emit(extra?)`             | Merges `extra`, adds `durationMs` and writes the line. Later calls are ignored.                    |
| `emitted`                  | `true` once `emit()` has run.                                                                    |

The level methods write nothing. The `fields` they take are merged into the event like `set()`. When the event is written:

- `level` is the most severe level recorded by `info`, `warn` or `error`, or `info` when there were none.
- `message` is the most recent message recorded at that level. Without one it is `"<METHOD> <route or path>"`, then the `operation`, then `"event"`.
- `requestLogs` lists every recorded call in order, as `{ level, message, timestamp }`. It is left out when there was at most one call.

After `emit()`, any further call to `set`, a level method, `setRoute` or `emit` is ignored, and the first one prints a `console.warn`. If you emit when you return a streaming `Response`, the line is written before the body has streamed: `durationMs` leaves out the streaming time, and log calls made while streaming are ignored.

## Errors with why and fix

`error()` accepts the thrown value plus optional `why`, `fix` and `link` strings. They are written under one `error` object. Other keys in `details` are merged into the event.

```typescript
log.error("Payment failed", {
  error: err,
  why: "The card issuer declined the charge",
  fix: "Ask the customer for another payment method",
  link: "https://runbooks.example.com/payments/declined",
  orderId: "o-123",
});
```

The event then has these fields, among the others:

```json
{"level":"error","message":"Payment failed","error":{"name":"Error","message":"Card declined","stack":"Error: Card declined\n    at …","why":"The card issuer declined the charge","fix":"Ask the customer for another payment method","link":"https://runbooks.example.com/payments/declined"},"orderId":"o-123"}
```

A value that is not an `Error` is written as `{ name: "Error", message: String(value) }`.

## Output fields

The logger writes these fields first, in this order, and leaves out any that are undefined: `level`, `message`, `timestamp`, `service`, `requestId`, `traceId`, `operation`, `method`, `path`, `route`, `status`, `durationMs`, `cf`, `error`, `requestLogs`. Your own fields follow.

- `timestamp` is the time `createLogger` ran, and `durationMs` is the time from then to `emit()`.
- `requestId` comes from the `x-request-id` header, then `cf-ray`, then `crypto.randomUUID()`.
- `traceId` comes from `ctx.tracing.getActiveSpan().spanContext().traceId`. If any part of that is missing or throws, or the ID is all zeros (an untraced request), the field is left out. See [custom spans](https://developers.cloudflare.com/workers/observability/traces/custom-spans/).
- `cf` holds only the `request.cf` keys you list in the `cf` option.
- `set()` and `emit()` can set `service`, `requestId`, `route`, `status` and the other context fields. The logger always computes `level`, `message`, `timestamp`, `durationMs` and `requestLogs`.
- `set()` copies plain objects, so changing them afterwards does not change the event. Arrays and other values are kept by reference. A plain object that contains itself is written with `"[Circular]"` at the repeat.

Logging never throws, so it cannot change the outcome of a request. If the event cannot be written as JSON (a `BigInt`, a class instance that references itself, a throwing `toJSON`), or merging `emit(extra)` or the `redact` function throws, the logger still writes one line. It holds the reserved fields that are strings, numbers or booleans, plus `logError`, which names the step that failed:

```json
{"level":"info","message":"GET /orders/:id","timestamp":"2026-12-15T15:50:54.745Z","service":"checkout-api","requestId":"8f2a1c3b9d4e5f60-ORD","method":"GET","path":"/orders/77","route":"/orders/:id","status":200,"durationMs":12,"logError":"serialise failed: Do not know how to serialize a BigInt"}
```

With a `redact` function, that line goes through `redact` too. If `redact` fails on it again, `message`, `path` and `route` are left out so no unredacted text is written.

Lines go to `console.log`, `console.warn` or `console.error` according to the level, so Workers Logs indexes every field.

## Level floor

The floor is `debug`, `info`, `warn`, `error` or `silent`, matched case-insensitively. The logger reads the `level` option first, then `env.POWERTOOLS_LOG_LEVEL`, then uses `info`. An event whose final level is below the floor is not written. `silent` writes nothing, errors included.

```jsonc
// wrangler.jsonc
{
  "vars": { "POWERTOOLS_LOG_LEVEL": "warn" },
}
```

With that setting, only requests that recorded a `warn` or `error` produce a line.

## Sampling

With `sampleRate` below 1, the logger decides at `emit()` whether to write the event. Events at level `error` are always written, so an error recorded late in a request is never dropped.

```typescript
const log = createLogger({ request, env, sampleRate: 0.1 }); // keep 10% of non-error events
```

## Redaction

Redaction is a separate entry point, so its patterns are only bundled when you import it. `createRedactor()` returns a function for the `redact` option. It runs on the final event just before it is written and replaces matches in every string at any depth. It leaves `timestamp`, `requestId` and `traceId` alone so correlation keeps working, and it copies values instead of changing objects you passed in.

```typescript
import { createLogger } from "@workers-powertools/logger";
import { BUILTIN_REDACT_PATTERNS, createRedactor } from "@workers-powertools/logger/redact";

const log = createLogger({ request, env, redact: createRedactor() });
log.set({ user: { email: "jane@example.com" } });
// "user":{"email":"[REDACTED_EMAIL]"}

// Or pick patterns, including your own:
const redact = createRedactor([
  BUILTIN_REDACT_PATTERNS.email,
  { regex: /acct_[A-Za-z0-9]+/g, replacement: "[REDACTED_ACCOUNT]" },
]);
```

The built-in patterns are `card`, `email`, `ipv4` and `jwt`.

## Migrating from 0.x

1.0 replaces the `Logger` class with `createLogger()`. Create the logger inside the handler for each request instead of at module scope.

| 0.x                                                                  | 1.0                                                     |
| -------------------------------------------------------------------- | ------------------------------------------------------- |
| `new Logger({ serviceName })` at module scope                        | `createLogger({ service, request, env, ctx })` per request |
| `logger.addContext(request, ctx, env)`, `resetContext()`             | Pass `request`, `env` and `ctx` to `createLogger`        |
| `logger.createEvent()`, `event.set()`, `event.emit()`                | `log.set()`, `log.emit()`                               |
| `logger.info()` writes a line immediately                            | `log.info()` records a call; `emit()` writes one line    |
| `persistentKeys`, `appendPersistentKeys`, `appendTemporaryKeys`      | `log.set()`                                             |
| `child()`, `withComponent()`, `withRpcContext()`                     | Create a logger per call with `operation`                |
| `correlation_id`, `duration_ms`, `error_name`, `error_message`       | `requestId`, `durationMs`, `error.name`, `error.message` |
| Levels `TRACE`, `CRITICAL`; log buffering; `debugSampleRate`          | Removed                                                 |
| `redact: { enabled, patterns }`                                      | `redact: createRedactor(patterns)`                      |
