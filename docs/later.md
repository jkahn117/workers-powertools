# Later

Now: fix idempotency correctness: payload hash comparison, `IN_PROGRESS` expiry, no caching of error responses.

- Move the examples and all usage docs from Wrangler to the `cf` CLI with `cloudflare.config.ts`; remove the outdated vendored skills under `.agents/skills/`; raise the Node floor to what `cf` needs.
- Write the `workers-observability` agent skill from the working code. Promote `why` and `fix` on errors (`link` optional).
- Release 1.0 of logger, metrics, idempotency and hono; then deprecate `commons` and the pre-1.0 logger and hono versions on npm (`npm deprecate "@workers-powertools/<pkg>@<1.0.0" "<message>"`).
- Logger hardening: `set()` and the level methods can still throw on throwing getters and Proxies; consider a BigInt-safe serialiser so a bad field does not drop the others.
