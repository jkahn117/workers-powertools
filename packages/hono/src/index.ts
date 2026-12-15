/**
 * @workers-powertools/hono
 *
 * Hono middleware adapters for all Workers Powertools utilities.
 *
 * @example
 * ```ts
 * import { Hono } from "hono";
 * import { injectLogger, type LoggerVariables } from "@workers-powertools/hono";
 *
 * const app = new Hono<{ Variables: LoggerVariables }>();
 * app.use(injectLogger({ service: "checkout-api" }));
 * ```
 */

export { injectLogger } from "./logger";
export { injectMetrics } from "./metrics";
export { injectIdempotency } from "./idempotency";
export type { InjectIdempotencyOptions } from "./idempotency";
export type { InjectLoggerOptions, LoggerVariables } from "./logger";
export type { InjectMetricsOptions, MetricsVariables } from "./metrics";
