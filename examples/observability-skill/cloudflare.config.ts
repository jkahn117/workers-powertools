import { bindings, defineConfig } from "cf/config";

import * as entrypoint from "./src/plain-worker.ts" with { type: "cf-worker" };

// The Worker behind the code in skills/workers-observability. Its tests import each module in
// src/ and call its handlers, so every example the skill quotes runs in workerd.
export default defineConfig({
  worker: {
    name: "observability-skill",
    compatibilityDate: "2026-04-08",
    entrypoint,
    observability: {
      enabled: true,
      logs: { headSamplingRate: 1 },
      traces: { enabled: true },
      issues: { enabled: true },
    },
    env: {
      // Read by createLogger, createMetrics and the Hono middleware.
      POWERTOOLS_SERVICE_NAME: bindings.text("orders-api"),
      POWERTOOLS_METRICS_NAMESPACE: bindings.text("shop"),
      // shop_metrics has the @workers-powertools/metrics layout; order_metrics has the layout
      // src/plain-metric.ts writes. One dataset, one layout.
      METRICS: bindings.analyticsEngineDataset({ name: "shop_metrics" }),
      ORDER_METRICS: bindings.analyticsEngineDataset({ name: "order_metrics" }),
      ORDERS: bindings.kv(),
    },
  },
});
