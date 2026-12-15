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

Revisit when: Analytics Engine gains named columns, or starts billing.

## Hono route: observed during dispatch, not looked up afterwards
2026-12-15

`injectLogger` and `injectMetrics` learn which route answered by watching `c.req.routeIndex` while Hono dispatches, because `routePath(c, -1)` returns the last route that matched and reports `/*` whenever an app has a catch-all. This depends on a Hono internal, so it falls back to the last match when the field does not behave as expected, which is also what happens on Hono 4.

Revisit when: Hono exposes the answering route to outer middleware.
Refs: [route tracing](../packages/hono/src/context.ts), #5
