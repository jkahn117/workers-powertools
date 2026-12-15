import { createMiddleware } from "hono/factory";
import type { Metrics, MetricsBackend } from "@workers-powertools/metrics";
import { MetricUnit } from "@workers-powertools/metrics";
import type { PipelineBinding } from "@workers-powertools/metrics/pipelines";
import { PipelinesBackend } from "@workers-powertools/metrics/pipelines";
import { executionContextOf, handlerRoutePath, traceRoutes } from "./context";

/**
 * Options for the injectMetrics middleware.
 */
export interface InjectMetricsOptions {
  /**
   * Factory function called once to construct the backend from the
   * Hono environment. Receives c.env so bindings are available.
   *
   * The factory is only invoked when no backend is set, or when the
   * binding reference has changed — not on every request.
   *
   * Defaults to a PipelinesBackend resolved from env.METRICS_PIPELINE
   * if that binding exists, otherwise no backend is set and a warning
   * is emitted.
   *
   * @example
   * // Pipelines (recommended)
   * backendFactory: (env) => new PipelinesBackend({ binding: env.METRICS_PIPELINE })
   *
   * // Analytics Engine (explicit opt-in — see AnalyticsEngineBackend docs)
   * backendFactory: (env) => new AnalyticsEngineBackend({ binding: env.ANALYTICS })
   */
  backendFactory?: (env: Record<string, unknown>) => MetricsBackend;
}

/**
 * Hono middleware that instruments each request with business metrics.
 *
 * Resolves the metrics backend on the first request (or when the binding
 * reference changes), records request duration and count with per-metric
 * dimensions (route, method, status), and flushes asynchronously via
 * ctx.waitUntil. Without an ExecutionContext (for example under
 * `app.request()` in tests) the flush is awaited before the response.
 *
 * `route` is the template of the route whose handler answered, resolved as
 * in `injectLogger`. When no handler route answered (an unmatched request,
 * or a global middleware that returned early) it is the constant `/*`,
 * never the raw path, which keeps the dimension low-cardinality.
 *
 * Dimensions are passed per-metric rather than accumulated on the Metrics
 * instance, avoiding concurrency hazards when multiple requests share the
 * same isolate.
 *
 * @example
 * // Default — uses env.METRICS_PIPELINE automatically
 * app.use(injectMetrics(metrics));
 *
 * // Custom binding name
 * app.use(injectMetrics(metrics, {
 *   backendFactory: (env) => new PipelinesBackend({ binding: env.MY_PIPELINE }),
 * }));
 *
 * // Analytics Engine (opt-in)
 * app.use(injectMetrics(metrics, {
 *   backendFactory: (env) => new AnalyticsEngineBackend({ binding: env.ANALYTICS }),
 * }));
 */
export function injectMetrics(
  metrics: Metrics,
  options?: InjectMetricsOptions,
) {
  return createMiddleware(async (c, next) => {
    // c.env is undefined under app.request() without bindings. Hono types it as `any`
    // when the middleware declares no bindings.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const env = (c.env ?? {}) as Record<string, unknown>;

    if (options?.backendFactory) {
      metrics.setBackend(options.backendFactory(env));
    } else {
      const defaultBinding = env["METRICS_PIPELINE"];
      if (defaultBinding) {
        metrics.setBackend(
          new PipelinesBackend({
            // The binding's shape comes from the caller's Wrangler config, not from types.
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion
            binding: defaultBinding as PipelineBinding,
          }),
        );
      }
    }

    const startTime = Date.now();
    const executionCtx = executionContextOf(c);
    traceRoutes(c);

    try {
      await next();

      const httpDimensions = {
        route: handlerRoutePath(c) ?? "/*",
        method: c.req.method,
        status: String(c.res.status),
      };

      metrics.addMetric(
        "request_duration",
        MetricUnit.Milliseconds,
        Date.now() - startTime,
        httpDimensions,
      );
      metrics.addMetric("request_count", MetricUnit.Count, 1, httpDimensions);
    } finally {
      if (executionCtx) {
        executionCtx.waitUntil(metrics.flush());
      } else {
        await metrics.flush();
      }
    }
  });
}
