# Choosing an observability tool for a Worker

Read this when deciding how a Worker writes its wide events and where they go. Each option writes the same wide event; they differ in what they do for you and where the data can be sent.

| Choose | When | What you get |
| --- | --- | --- |
| The platform alone | The response status says everything about the outcome: a proxy, a redirect | Invocation logs, traces, Workers metrics and Issues from the config block |
| `console.log` of one JSON object | A Worker with a few routes and no team-wide conventions to enforce | Full control and no dependency; you write the level logic, error shape and serialisation guard yourself, as in [wide-events.md](wide-events.md) |
| `@workers-powertools/logger`, `metrics`, `hono` | Several Workers that should write the same fields, or business metrics on Analytics Engine | A per-request logger that resolves the level, writes `why`, `fix` and `link`, samples while keeping every error, redacts, and never throws; metrics with declared dimensions; Hono middleware. No runtime dependencies. See [powertools.md](powertools.md) |
| evlog | Events must reach a third party through drains (Axiom, Sentry, Datadog, Better Stack, Grafana Loki, ClickHouse, OTLP and others), or you need tail sampling that keeps an event by its duration, status or path after the outcome is known | Wide events, structured errors with `why`, `fix` and `link`, a Workers adapter that registers drain calls with `waitUntil`, and a Hono middleware that waits for a streamed body to finish. Larger than the options above |
| OpenTelemetry export | The team already runs an OTLP backend | Workers sends its logs and traces to named destinations from the config, with no code. It does not export custom metrics |

The options combine: `console.log` and the powertools packages write to `console`, so their events reach Workers Logs, Logpush and OpenTelemetry export alike.

Sources: [evlog: Cloudflare Workers](https://www.evlog.dev/integrate/frameworks/cloudflare-workers), [evlog: sampling](https://www.evlog.dev/learn/sampling), [evlog: structured errors](https://www.evlog.dev/learn/structured-errors), [evlog documentation index](https://evlog.dev/llms.txt), [Workers OpenTelemetry export](https://developers.cloudflare.com/workers/observability/opentelemetry-export/). The powertools decision against adopting evlog, which measured it at about 17 KB gzipped, is in [docs/decisions.md](https://github.com/jkahn117/workers-powertools/blob/main/docs/decisions.md).
