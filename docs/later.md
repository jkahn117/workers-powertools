# Later

**Reminder for Josh:** deprecate `tracer`, `agents`, `astro` and `tanstack-start` on npm. Steps are in [npm-deprecation.md](npm-deprecation.md).

Now: fix idempotency correctness: payload hash comparison, `IN_PROGRESS` expiry, no caching of error responses.

- Metrics: make Analytics Engine the preferred backend with a declared dimension order per metric; update the Pipelines backend and README for Basin; handle the 250 data points per invocation cap. Fold `commons` into `metrics` and drop the package (only metrics uses it).
- Write the `workers-observability` agent skill from the working code. Promote `why` and `fix` on errors (`link` optional).
- Release 1.0 of logger, metrics, idempotency and hono; then deprecate the pre-1.0 logger and hono versions ([npm-deprecation.md](npm-deprecation.md)).
- Logger hardening: `set()` and the level methods can still throw on throwing getters and Proxies; consider a BigInt-safe serialiser so a bad field does not drop the others.
