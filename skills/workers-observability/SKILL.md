---
name: workers-observability
description: "Observability for Cloudflare Workers with wide events. Use when adding or reviewing logging, tracing, metrics or error reporting in a Worker, or choosing an observability tool for one."
---

# Workers observability

Each unit of work in a Worker writes one wide event, and the platform records everything else. A unit of work is a request, a queue batch, a cron run, or one Durable Object call. The steps hold with or without the `@workers-powertools/*` packages.

To add observability, do steps 1 to 5 in order. To review a Worker, check every "Done when" item against its code and report each one that fails, with file and line.

## 1. Turn on the platform

Set this in the Worker's `cloudflare.config.ts`, under `worker`:

<!-- source: examples/observability-skill/cloudflare.config.ts -->

```typescript
observability: {
  enabled: true,
  logs: { headSamplingRate: 1 },
  traces: { enabled: true },
  issues: { enabled: true },
},
```

`enabled` turns on Workers Logs only; `traces` and `issues` turn on tracing and error grouping. Cloudflare then records for every invocation, with no code:

- an invocation log with the method, URL, headers, `cf` properties, response status, outcome, and CPU and wall time;
- `$metadata.requestId` and `$metadata.traceId` on every log line of the invocation;
- spans for the handler, `fetch`, binding calls and RPC, joined into one trace across service bindings and Durable Objects (tracing is in open beta);
- request counts, errors, CPU time and wall time per Worker;
- Workers Issues, which groups uncaught exceptions, failed invocations, 5xx responses and `console.error` lines.

Write only what the platform cannot know: the route template, the business IDs and counts, and the outcome. Time a step inside a request with a custom span, `tracing.enterSpan(name, callback)` from `cloudflare:workers`.

When the response status already says everything about the outcome, as in a proxy or a redirect Worker, the platform alone is enough: stop after this step.

Limits, query tools, sampling, export, pricing and custom spans, each with its source: [references/platform.md](references/platform.md). Read it before you configure export or sampling, or rely on a limit.

Done when:

- [ ] `observability.enabled`, `observability.traces.enabled` and `observability.issues.enabled` are `true`.
- [ ] Wide events and metrics hold only what the platform cannot know.

## 2. Write one wide event per unit of work

1. Create the wide event inside the handler, as a local value. Module scope holds only what every request may share, such as configuration and metric declarations: one isolate serves overlapping requests, and state one request writes at module scope is read by another.
2. Add to it while the work runs: the route template (`/orders/:id`, not `/orders/42`), the IDs and counts of what the work touched, and the outcome.
3. Write it once, from `finally` or from middleware, as one JSON line at its level: `console.log`, `console.warn` or `console.error`.

Give every wide event `level`, `message`, `service`, `requestId`, `traceId`, `method`, `path`, `route`, `status` and `durationMs`. For a queue batch, cron run or Durable Object call, `operation` names the work in place of `method`, `path` and `route`. Name fields in camelCase and group related ones (`order: { id, total }`). Take `requestId` from `x-request-id`, then `cf-ray`, then `crypto.randomUUID()`; unlike `$metadata.requestId`, it carries the caller's ID and can join the wide event to metric data points and downstream services.

The level is the most severe outcome recorded; a later, milder outcome leaves it unchanged. A 200 response is a `warn` when the business outcome failed, and an expected client failure, such as a declined card, is a `warn`.

Code that does this:

- Without the packages, a tested Worker with its helpers, a test of the module-scope leak, and wide events for the other units of work: [references/wide-events.md](references/wide-events.md).
- With `@workers-powertools/logger` in a plain Worker, or `@workers-powertools/hono` in a Hono app: [references/powertools.md](references/powertools.md).

Done when:

- [ ] Every handler (`fetch`, `queue`, `scheduled`, each Durable Object method and alarm) creates its wide event inside the handler.
- [ ] Request state lives only in values created inside a handler.
- [ ] Every path through a handler, including a thrown error, writes exactly one wide event.
- [ ] Every wide event has the fields above, in camelCase, with `route` as a template.

## 3. Record errors with why and fix

An error record says what failed, `why` it failed in plain words, and the `fix`: what the reader does next. Add `link` when a runbook exists.

Bad: the reader learns that something timed out and nothing else.

<!-- event: bad-error -->

```json
{"level":"error","message":"Payment failed","error":{"name":"Error","message":"Timed out after 5000 ms"}}
```

Good (`stack` and the other fields left out):

<!-- event: good-error -->

```json
{"level":"error","message":"Payment failed","error":{"name":"Error","message":"Timed out after 5000 ms","why":"The payment provider did not answer within 5 seconds, so the card was not charged","fix":"Retry with the same Idempotency-Key; if it keeps failing, check the provider's status page","link":"https://status.example.com/payments"}}
```

- Write `why` and `fix` where the code knows the cause, such as the `catch` around the payment call. In a catch-all, record the error alone.
- Record each failure once: catch it, record it and answer, or let it throw to the one place that records it.
- Write a handled error at level `error`, so Issues groups it and can alert on it.

Done when:

- [ ] Every error record whose cause the code knows has `why` and `fix`.
- [ ] Each failure produces one record, at level `error`; expected client failures are `warn`.

## 4. Add a metric for numbers the wide events cannot give

Wide events answer questions about requests for the seven days Workers Logs keeps them. Add a metric for a business number you chart or bill on over longer periods, or one that must stay countable while logs are head-sampled: orders placed, payment failures by provider. Leave request counts and latency to the platform.

Use Workers Analytics Engine. Choose Basin Pipelines instead for exact counts, retention past three months, or well over 10 million data points a month.

Before you write a data point or a query, read [references/metrics.md](references/metrics.md): Analytics Engine stores dimensions by position and samples on write, and its rules keep the layout and the numbers right.

Done when:

- [ ] Each metric answers a question the wide events cannot.
- [ ] Each metric and each query follows the rules in references/metrics.md.

## 5. Keep telemetry small, safe and off the response path

- Log IDs, counts and outcomes. Bodies, secrets, tokens and personal data stay out of every field; redaction is a second line of defence on the finished wide event.
- Keep each wide event to scalars and small objects, with counts in place of arrays: Workers Logs and Logpush truncate large output.
- Sample with `logs.headSamplingRate` and `traces.headSamplingRate`. Sampling in code decides when the wide event is written, after its level is known, and keeps every error.
- Pass asynchronous telemetry writes, such as a metrics flush or a call to a log API, to `ctx.waitUntil()`, so the response goes out first.
- Logging code catches its own failures and writes a smaller wide event, so the response is the same with telemetry working or broken.

Done when:

- [ ] Fields hold IDs, counts and outcomes, and none holds a body, secret, token or personal data.
- [ ] Any sampling in code keeps every `error` event.
- [ ] Every asynchronous telemetry write goes through `ctx.waitUntil()`, and every logging call catches its own failures.

## Choosing a tool

Deciding between `console.log`, the `@workers-powertools` packages, evlog and OpenTelemetry export, or asked whether a library is needed at all: [references/choosing-tools.md](references/choosing-tools.md).
