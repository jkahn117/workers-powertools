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

## Idempotency: what 1.0 guarantees, and the defaults behind it
2026-12-15

D1 is the layer that keeps the promise: it claims a key with one conditional `INSERT ... ON CONFLICT DO UPDATE ... WHERE` statement, so concurrent first calls cannot both run. KV is kept but documented as best effort, because it has no conditional write and other locations can serve a stale miss for 60 seconds or more; a Durable Object layer was left out of this change. Payload validation is on by default because replaying another payload's result is a silent wrong answer, while a false mismatch fails loudly and is fixed by hashing a stable payload. An `IN_PROGRESS` claim lives 60 seconds by default, separate from the result TTL: long enough to cover the default 30-second CPU limit with waiting time, short enough that a crashed run blocks retries for a minute, not an hour. The Hono middleware stores responses below 400 and releases the key on 400 and above or a thrown error, so a failure is retried instead of replayed; 3xx is stored because a redirect after a POST usually means the work happened. A live record that cannot be read fails instead of counting as absent, since it may stand for work that already ran.

Revisit when: KV gains a conditional write, a user needs a run longer than the in-progress lifetime (consider a lease that the running call extends), or keys need namespacing per function or tenant inside one store.
