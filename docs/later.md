# Later

Now: nothing scheduled. Logger, metrics, idempotency and hono are at 1.0 on npm, and the removed and pre-1.0 versions are deprecated.

- Logger hardening: `set()` and the level methods can still throw on throwing getters and Proxies; consider a BigInt-safe serialiser so a bad field does not drop the others.
- After 1.0, check `testing-workers-powertools` and `workers-observability` against each other for overlap.
- Build `@workers-powertools/hono` with the same whitespace-only minify as logger and metrics (`pack.minify` in its `vite.config.ts`); the root entry is at 3.5 KB of its 4 KB budget.
- The Workers Issues line in `skills/workers-observability/SKILL.md` ("… 5xx responses and `console.error` lines") is incomplete; check it against the Issues docs and complete it.
