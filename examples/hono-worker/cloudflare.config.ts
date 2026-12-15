import { bindings, defineConfig } from "cf/config";

import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "hono-worker",
    compatibilityDate: "2026-04-08",
    entrypoint,
    // Workers Logs: the logger's one JSON line per request is queryable in the dashboard and API.
    observability: {
      enabled: true,
      // Lower this for high-traffic Workers to manage cost.
      logs: { headSamplingRate: 1 },
      traces: { enabled: true },
    },
    env: {
      // Read by the Hono middleware: injectLogger uses the service name and log level,
      // injectMetrics the service name and metrics namespace.
      POWERTOOLS_SERVICE_NAME: bindings.text("hono-worker"),
      POWERTOOLS_LOG_LEVEL: bindings.text("INFO"),
      POWERTOOLS_METRICS_NAMESPACE: bindings.text("items-api"),
      // Business metrics. The dataset is created on the first write. Query it with the SQL API:
      // https://developers.cloudflare.com/analytics/analytics-engine/sql-api/
      METRICS: bindings.analyticsEngineDataset({ name: "items_api_metrics" }),
      // The idempotency store. With no `id`, `cf deploy` creates a namespace and binds it but
      // does not write the ID back here. To pin one, create it with
      // `cf kv namespaces create --title <TITLE>` and pass its ID as `id`.
      IDEMPOTENCY_KV: bindings.kv(),
    },
  },
});
