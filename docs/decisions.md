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

## Idempotency: what 1.0 guarantees, and the defaults behind it
2026-12-15

D1 is the layer that keeps the promise: it claims a key with one conditional `INSERT ... ON CONFLICT DO UPDATE ... WHERE` statement, and stores the result or releases the key only while the row is still that claim (`status = 'IN_PROGRESS' AND expires_at = ?`), so a run that outlives its claim cannot overwrite or delete the record of the run that took the key over. The claim's expiry identifies it, rather than a token column, so the D1 schema stays as in 0.x; two claims on one key share an expiry only if taken in the same millisecond. KV is kept but documented as best effort, because it has no conditional write, other locations can serve a stale miss for 60 seconds or more, and its checks are a read before a write; a Durable Object layer was left out of this change. Payload validation is off by default in `makeIdempotent`, because it hashes the whole event and a queue `Message` carries an `attempts` count that changes on every delivery; the Hono middleware's fingerprint of method, path, query and body is on by default, because those stay the same when a client retries. An `IN_PROGRESS` claim lives 60 seconds by default, separate from the result TTL, so a crashed run blocks retries for a minute, not an hour. No default can cover every run: an HTTP request has no wall-time limit while the client is connected, waiting on I/O is not CPU time, and a queue consumer can run for 15 minutes, so the README says to set it above the longest run. The Hono middleware stores responses below 400 and releases the key on 400 and above or a thrown error, so a failure is retried instead of replayed; 3xx is stored because a redirect after a POST usually means the work happened. A failed result write is tried once more, since it is fenced and so safe to repeat, except after a `TypeError`, which `JSON.stringify` throws for a result it cannot hold; errors are never classified by their message. A result or response whose write fails twice, for any reason including a storage outage, is replaced by a `COMPLETED_WITHOUT_RESULT` record for the result lifetime, fenced to the claim like the result, so retries get `IdempotencyResultNotStoredError` (in Hono a 409 with the code `idempotency_response_not_stored` and the `Location` header) until it expires, instead of running the work again once the claim expires. The cost is that two failed writes in a row lose a result that would have fit, and retries get the not-stored answer for the whole result lifetime. The record reacts to the failed write rather than checking each store's size limit, and is a status rather than a reserved result shape so a stored result can never be mistaken for it. A `resultSummary` that throws or cannot be stored is dropped, and the record is written without it. Only when that write fails too does the claim stay until it expires. A live record that cannot be read throws `IdempotencyMalformedRecordError` instead of counting as absent, since it may stand for work that already ran.

Replaced: payload validation on by default, dropped because passing a queue message made every redelivery after a success fail with a mismatch; the claim lifetime's stated reason of covering "the default 30-second CPU limit with waiting time", which was wrong because waiting is not CPU time; and "a response that cannot be stored keeps its claim", dropped because once the claim expired a retry ran the handler again.

Revisit when: KV gains a conditional write, a user needs a run longer than the in-progress lifetime (consider a lease that the running call extends), keys need namespacing per function or tenant inside one store, or clock skew between isolates matters (compare expiry against the database's clock in SQL).
Refs: [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [Queues limits](https://developers.cloudflare.com/queues/platform/limits/)

## Tooling: examples and docs use the `cf` CLI with the Vite bundler
2026-12-16

The examples declare their Worker and bindings in `cloudflare.config.ts`, build through `@cloudflare/vite-plugin` under `cf dev`, `cf build` and `cf deploy`, and test on `@cloudflare/vitest-plugin`, and the docs show `cf` commands, because `cf` is generally available and this path runs on the same `vp`, Vite and Vitest as the packages, so the examples are checked in `pnpm check`. Keeping Wrangler, or `cf` with the Wrangler bundler, was rejected because it meant a second build tool and a second Vitest for two examples. `cf` has no Basin Pipelines setup wizard and no Basin SQL command, so the Pipelines guide creates each resource with `cf pipelines ...` and queries through the Basin SQL REST API; the cost is a Node floor of `^22.23.0 || ^24.22.0 || ^26.12.0` and `vite` and `vitest` overrides that move with `vite-plus`.

Revisit when: `cf` gains a Basin SQL or Pipelines setup command, or the Cloudflare plugins stop supporting the Vite or Vitest that `vite-plus` ships.
Refs: [cf CLI](https://developers.cloudflare.com/cf/), [Wrangler to cf reference](https://developers.cloudflare.com/cf/wrangler/reference/), [Basin SQL query API](https://developers.cloudflare.com/basin-sql/query-data/#query-via-api)

## Skills: published in `skills/`, with code quoted from a tested example
2026-12-17

`workers-observability` lives in `skills/` because the `skills` CLI discovers that directory and the skill is for other projects; the contributor skill stays in `.agents/skills/`, which the CLI also discovers, so installing without `--skill` offers both. Every TypeScript and JSON block in the skill carries a marker naming its source in `examples/observability-skill`, a private Worker whose tests run that code in workerd, and a test there fails when a block no longer matches the file or the event the code writes. Writing the examples inline was rejected because untested snippets drift from the packages' API.

Revisit when: a second published skill needs its own example package, or the CLI gains a way to publish one skill without the others.
Refs: [Creating skills: discovery](https://github.com/vercel-labs/skills/blob/main/docs/creating-skills.md#skill-discovery)
