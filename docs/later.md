# Later

Now: release 1.0 of logger, metrics, idempotency and hono; then deprecate `commons` and the pre-1.0 logger and hono versions on npm (`npm deprecate "@workers-powertools/<pkg>@<1.0.0" "<message>"`).

- Logger hardening: `set()` and the level methods can still throw on throwing getters and Proxies; consider a BigInt-safe serialiser so a bad field does not drop the others.
- After 1.0, check `testing-workers-powertools` and `workers-observability` against each other for overlap.
