---
"@workers-powertools/logger": patch
"@workers-powertools/metrics": patch
"@workers-powertools/idempotency": patch
"@workers-powertools/hono": patch
---

The READMEs and the metrics Pipelines guide now configure Workers with `cloudflare.config.ts` and use the `cf` CLI instead of Wrangler. The Basin SQL query in `PIPELINES_SETUP.md` calls the Basin SQL REST API, because `cf` has no command for it, and the guide creates the bucket, stream, sink and pipeline one command at a time, since `cf` has no setup wizard.

`AnalyticsEngineBackend` and `PipelinesBackend` reword the error they raise when the binding is undefined, which the metrics recorder reports in its `console.warn`: it now names `bindings.analyticsEngineDataset()` or `bindings.pipeline({ streamId })` in `cloudflare.config.ts` instead of the Wrangler configuration keys. Nothing else changes.
