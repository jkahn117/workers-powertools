# What Cloudflare already records

Read this before configuring sampling or export, relying on a limit, adding custom spans, or estimating cost. Each fact names its source page; all were checked in December 2026, and tracing is in open beta, so recheck its parts before relying on them.

## Configuration

`cloudflare.config.ts` spells the Wrangler keys in camelCase (`headSamplingRate` for `head_sampling_rate`, `invocationLogs` for `invocation_logs`). The `observability` type in `cf/config` lists every option: `logs` and `traces` each take `enabled`, `headSamplingRate`, `persist` and `destinations`, and there are `issues.enabled` and a top-level `logpush`. Cloudflare plans to have `observability.enabled` turn on tracing too, behind a newer compatibility date.

Sources: the `observability` and `logpush` types in `cf/config` (`@cloudflare/config` 1.2.0, shipped with `cf` 1.1.0); [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/); [Traces](https://developers.cloudflare.com/workers/observability/traces/); [Issues](https://developers.cloudflare.com/workers/observability/issues/).

## Workers Logs

- **Captured.** Invocation logs, `console` output, errors and uncaught exceptions. The invocation log for a `fetch` holds the URL, method, headers, selected `request.cf` fields, path and query, and the response status, plus `$workers.outcome`, `$workers.cpuTimeMs` and `$workers.wallTimeMs`. It never holds request bodies, response headers or response bodies.
- **Correlation.** Every log from one invocation shares `$metadata.requestId`; `$metadata.traceId` is the invocation's trace ID, and `$metadata.rayId` the Ray ID for a `fetch`.
- **Structured lines.** Workers Logs extracts and indexes the fields of a JSON line, and gives `console.error` lines error severity. A value inside a message string is found only by text match.
- **Built-in redaction.** Header values for `cookie`, `set-cookie` and names containing `auth`, `jwt`, `key`, `secret` or `token`; ID-like and card-like URL segments; matching query parameters; URL credentials. It is heuristic, keeps client IPs in headers such as `cf-connecting-ip`, and leaves the content of your own lines as you wrote it.
- **Limits.** Seven days of retention. A single log over 256 KB is truncated and marked `$cloudflare.truncated`. A request records at most 256 KB of log data in total (console output, exceptions, request metadata and headers); past that, nothing more is recorded for it, in logs, live tail or Tail Workers.
- **Sampling.** `logs.headSamplingRate` from 0 to 1 decides per request whether its logs are kept; a kept request keeps all of its logs. Alerts on log queries miss events that sampling dropped.

Sources: [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/), [Workers limits: log size](https://developers.cloudflare.com/workers/platform/limits/#log-size), [Workers best practices](https://developers.cloudflare.com/workers/best-practices/workers-best-practices/).

## Querying and alerting

- **Query Builder**, in the dashboard under the Worker's Observability tab: filters, group-by, counts, sums, averages and percentiles (P50 to P999) over any logged field.
- **REST API**: list keys, run a query, and list a key's values; `cf o11y telemetry query` runs a query from the CLI.
- **Live tail**: `cf observability tail --worker <WORKER_NAME>` streams Workers Logs as JSON lines once the Worker is deployed with logs on. Under high traffic, live logs drop some messages.
- **Issues**, once `issues.enabled` is set, groups uncaught exceptions, failed invocations, 5xx responses, and console lines at error level or containing an `Error` object or stack trace. It processes traffic from the moment it is turned on, and automations notify on an issue. A `console.warn` line without an error object or stack trace is left out, so alert on warnings with a Monitor.
- **Monitors** run a log query on a schedule and notify when a count crosses a threshold.

Sources: [Query Builder](https://developers.cloudflare.com/workers/observability/query-builder/), [Real-time logs](https://developers.cloudflare.com/workers/observability/logs/real-time-logs/), [Issues](https://developers.cloudflare.com/workers/observability/issues/), [Workers Logs: alerts](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#alert-on-application-events). `cf o11y telemetry query` is from `cf` 1.1.0's own help.

## Traces

- **Status.** Open beta. Span and attribute names may still change.
- **Automatic spans.** Outbound `fetch`, binding calls (KV, R2, Durable Objects and others), RPC calls, and the handler itself, with no code.
- **Propagation.** Trace context crosses service bindings and Durable Object calls, so a request through several Workers is one trace (since May 2026). It is not sent to services outside Cloudflare yet: there is no automatic `traceparent` header, and `spanContext().traceFlags` does not reflect sampling, so a `traceparent` built from it would mislead the receiver.
- **Custom spans.** `import { tracing } from "cloudflare:workers"`, or `ctx.tracing`. `tracing.enterSpan(name, callback)` ends the span when the callback returns or its promise settles; `startActiveSpan` and `startSpan` need `span.end()`. `span.setAttribute`, `span.recordException` and `span.setStatus` annotate it. Names are cut to 64 bytes, and a span holds about 64 KB of attributes. `console` calls inside a span are attributed to it.
- **Trace ID.** `tracing.getActiveSpan()?.spanContext().traceId` is 32 hex characters and matches the invocation's logs. It is all zeros when observability is off for the Worker, and still non-zero when logs are on but the request was not sampled for tracing.
- **Sampling and retention.** `traces.headSamplingRate`, default 1, separate from logs. Seven days.
- **Timing.** Spans around code that does no I/O can show 0 ms, because the runtime advances its clock only on I/O.

A custom span from the examples, around a call whose outcome the wide event records:

<!-- source: examples/observability-skill/src/powertools-worker.ts -->

```typescript
// A custom span times the charge in the trace; the event records the outcome.
const order = await tracing.enterSpan("chargeCard", (span) => {
  span.setAttribute("cart.total", total);
  return chargeCard(token, total);
});
```

Sources: [Traces](https://developers.cloudflare.com/workers/observability/traces/), [Custom spans](https://developers.cloudflare.com/workers/observability/traces/custom-spans/), [Known limitations](https://developers.cloudflare.com/workers/observability/traces/known-limitations/), [Automatic tracing across Durable Object and Worker subrequests](https://developers.cloudflare.com/changelog/post/2026-05-07-automatic-tracing-across-do-and-worker-subrequests/).

## Platform metrics

Workers metrics show, per Worker, total, successful and errored requests, subrequests, wall time, CPU time, duration and memory as percentiles, and invocation statuses (exception, exceeded resources, client disconnected). The same data is in the GraphQL Analytics API.

Source: [Metrics and analytics](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/).

## Export

- **OpenTelemetry.** Create a destination under Observability > Destinations in the dashboard, then list its name in `logs.destinations` or `traces.destinations` and redeploy. `persist: false` sends data only to the destination. A custom receiver must accept OTLP over HTTP with JSON. Workers infrastructure metrics and custom metrics cannot be exported this way. Cloudflare recommends this over Logpush for new integrations.
- **Logpush.** Sends the Workers Trace Events dataset (request metadata, `console` output, exceptions) to R2, Basin Pipelines, S3 or a logging provider. Workers Paid only. Set `logpush: true` on the Worker and create a job. The `logs` and `exceptions` fields together are truncated past 16,384 characters, which a large wide event can exceed.
- **Tail Workers** receive each invocation's events in code, for custom filtering, sampling or forwarding.

Sources: [OpenTelemetry export (Workers)](https://developers.cloudflare.com/workers/observability/opentelemetry-export/), [OpenTelemetry destinations](https://developers.cloudflare.com/observability/export/opentelemetry/), [Workers Logpush](https://developers.cloudflare.com/workers/observability/logs/logpush/), [Tail Workers](https://developers.cloudflare.com/workers/observability/logs/tail-workers/).

## Pricing

From December 1, 2026, Workers Logs, Workers traces and Issues share one Observability allowance per account, billed by size, not by event count:

|  | Free | Paid |
| --- | --- | --- |
| Ingestion | 0.5 GB a day, then ingestion stops until 00:00 UTC | 50 GB per billing cycle, then $0.25 per GB |
| Storage | seven days of retention | 10 GB-month per billing cycle, then $0.10 per GB-month |

An event's size includes the attributes Cloudflare adds to it, and sampling lowers both figures. Paid accounts have a 5 TB daily ingestion limit, past which Cloudflare samples the account for the rest of the UTC day. Data persisted alongside an OpenTelemetry export counts too, unless `persist` is `false`.

Source: [Observability pricing](https://developers.cloudflare.com/observability/pricing/).

## Background work

`ctx.waitUntil(promise)` keeps the invocation alive for the promise after the response is sent, for up to 30 seconds after the response or a client disconnect, shared by every `waitUntil` call in the request. Work that is neither awaited nor passed to it can be cancelled when the invocation ends.

Source: [Context: waitUntil](https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil).
