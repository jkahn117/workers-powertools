import { defineConfig } from "tsup";

export default defineConfig({
  entry: [
    "src/index.ts",
    "src/logger.ts",
    "src/metrics.ts",
    "src/idempotency.ts",
  ],
  format: ["esm"],
  dts: true,
  clean: true,
  sourcemap: true,
  external: [
    "@workers-powertools/logger",
    "@workers-powertools/metrics",
    "@workers-powertools/metrics/pipelines",
    "@workers-powertools/idempotency",
    "hono",
  ],
});
