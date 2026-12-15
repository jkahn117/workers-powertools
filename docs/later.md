# Later

Now: nothing scheduled. Logger, metrics, idempotency and hono are at 1.0 on npm, and the removed and pre-1.0 versions are deprecated.

- Logger hardening: `set()` and the level methods can still throw on throwing getters and Proxies; consider a BigInt-safe serialiser so a bad field does not drop the others.
- After 1.0, check `testing-workers-powertools` and `workers-observability` against each other for overlap.
