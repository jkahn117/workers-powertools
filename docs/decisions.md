# Decisions

## Scope: metrics, idempotency, a slim logger and a skill
2026-12-14

The tracer, the Agents adapter, and the Astro and TanStack Start adapters are deprecated because native custom spans, automatic trace propagation and the Agents SDK's own observability now cover them. Keeping all nine packages was rejected: one maintainer, and most of the effort would go to parts the platform owns. Every package that stays moves to 1.0.

Revisit when: Workers ships a native custom metrics API or native dedupe.

## Logger: request-scoped, built here instead of adopting evlog
2026-12-14

The logger is one object per request with no module-scope state, which removes the cross-request leak in #5 by construction. evlog passed the same test but measured about 17 KB gzipped against a 6 KB budget, most of it drains the platform replaces. Its API design is the model for ours.

Revisit when: a project needs third-party drains or tail sampling.
Refs: #5, #4

## Metrics: Analytics Engine preferred, with declared dimensions; Pipelines secondary
2026-12-14

Analytics Engine is the default backend because it needs one binding and no provisioning. Each metric declares its dimensions in a fixed order so blob positions stay stable. Basin Pipelines stays as the opt-in for exact counts, retention beyond three months, or volume above about 10 million points a month, where its write path is cheaper.

Declarations live at module scope in `defineMetrics`, which throws at startup on a declaration that cannot be written consistently; data points go to a recorder that `createMetrics` makes per unit of work, as the logger does, so nothing a request mutates is shared. The layout is fixed: index1 is the metric name, so sampling is per metric and a rare metric keeps its resolution; blob1 to blob5 hold namespace, service, metric, unit and requestId; declared dimensions follow, with `""` for a missing one, which caps a metric at 15. An undeclared dimension is ignored with one warning per recorder rather than written or thrown. A recorder keeps the first 250 points and reports the rest as one count at flush. `flushSync` and `autoFlush` went: a recorder per unit of work makes `flush()` the one write path. The Pipelines record keeps `correlation_id` so existing streams, whose schemas cannot change, keep working.

`injectMetrics` records `request_duration` and `request_count` only with `requestMetrics: true`, because the platform dashboard and the logger's event already report them; when on, they go to a second recorder and the handler's recorder gets two fewer points of the backend's limit, so a busy handler cannot push them out. `createMetrics` accepts only the frozen object `defineMetrics` returned, a WeakSet lookup per recorder, so the layout it writes is the one that was validated.

Revisit when: Analytics Engine gains named columns, or starts billing, or raises the 20-blob or 250-point limits.

## Hono route: observed during dispatch, not looked up afterwards
2026-12-15

`injectLogger` and `injectMetrics` learn which route answered by watching `c.req.routeIndex` while Hono dispatches, because `routePath(c, -1)` returns the last route that matched and reports `/*` whenever an app has a catch-all. This depends on a Hono internal, so it falls back to the last match when the field does not behave as expected, which is also what happens on Hono 4.

Revisit when: Hono exposes the answering route to outer middleware.
Refs: [route tracing](../packages/hono/src/context.ts), #5
