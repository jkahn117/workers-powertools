import { createMiddleware } from "hono/factory";
import { createMetrics, MetricUnit } from "@workers-powertools/metrics";
import type { CreateMetricsOptions, MetricDefinitions, Metrics, MetricsBackend } from "@workers-powertools/metrics";
import { executionContextOf, handlerRoutePath, traceRoutes } from "./context";

/** The metrics `injectMetrics` records for every request. Their names are reserved. */
const requestMetricDefinitions = {
  request_duration: { unit: MetricUnit.Milliseconds, dimensions: ["route", "method", "status"] },
  request_count: { unit: MetricUnit.Count, dimensions: ["route", "method", "status"] },
} as const;

type RequestMetricDefinitions = typeof requestMetricDefinitions;

/** Hono variables set by `injectMetrics`. Pass the type of your `defineMetrics` result. */
export interface MetricsVariables<D extends MetricDefinitions = Record<never, never>> {
  metrics: Metrics<D & RequestMetricDefinitions>;
}

/**
 * Options for `injectMetrics`: the `createMetrics` options except
 * `request`, `requestId` and `env`, which come from the Hono context, and
 * `backend`, which is built from `c.env` on each request.
 */
export interface InjectMetricsOptions<D extends MetricDefinitions, B extends object> extends Omit<
  CreateMetricsOptions<D>,
  "definitions" | "backend" | "request" | "requestId" | "env"
> {
  /** Your metric declarations from `defineMetrics`. */
  definitions?: D;
  /** Builds the backend from the request's bindings, such as `(env: Env) => new AnalyticsEngineBackend({ binding: env.METRICS })`. */
  backend: (env: B) => MetricsBackend;
}

const PREFIX = "[workers-powertools/hono]";

/**
 * Hono middleware that creates one metrics recorder per request as
 * `c.var.metrics`, records `request_duration` and `request_count` with
 * `route`, `method` and `status` after the handler, and flushes through
 * `ctx.waitUntil()`. Without an `ExecutionContext` (under `app.request()`)
 * it awaits the flush instead.
 *
 * `route` is the template of the route whose handler answered, resolved as
 * in `injectLogger`, or the constant `/*` when none did, never the raw
 * path. A failing backend or backend factory warns and never affects the
 * response.
 *
 * Throws when `definitions` declares `request_duration` or `request_count`.
 *
 * @example
 * ```ts
 * const definitions = defineMetrics({ itemCreated: { unit: MetricUnit.Count, dimensions: ["source"] } });
 * const app = new Hono<{ Bindings: Env; Variables: MetricsVariables<typeof definitions> }>();
 * app.use(injectMetrics({ definitions, backend: (env: Env) => new AnalyticsEngineBackend({ binding: env.METRICS }) }));
 * app.post("/items", (c) => {
 *   c.var.metrics.add("itemCreated", 1, { source: "api" });
 *   return c.json({ ok: true }, 201);
 * });
 * ```
 */
export function injectMetrics<const D extends MetricDefinitions = Record<never, never>, B extends object = object>(
  options: InjectMetricsOptions<D, B>,
) {
  const { definitions: declared, backend: buildBackend, ...rest } = options;
  for (const name of Object.keys(requestMetricDefinitions)) {
    if (declared && Object.hasOwn(declared, name)) {
      throw new TypeError(`${PREFIX} "${name}" is recorded by injectMetrics; give your metric another name.`);
    }
  }
  const definitions = { ...declared, ...requestMetricDefinitions };

  return createMiddleware<{ Bindings: B; Variables: MetricsVariables<D> }>(async (c, next) => {
    let backend: MetricsBackend | undefined;
    try {
      backend = buildBackend(c.env);
    } catch (error) {
      console.warn(
        `${PREFIX} The metrics backend factory threw: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const metrics = createMetrics({ ...rest, definitions, backend, request: c.req.raw, env: c.env });
    c.set("metrics", metrics);

    const startTime = Date.now();
    const executionCtx = executionContextOf(c);
    traceRoutes(c);

    try {
      await next();
      const dimensions = {
        route: handlerRoutePath(c) ?? "/*",
        method: c.req.method,
        status: String(c.res.status),
      };
      metrics.add("request_duration", Date.now() - startTime, dimensions);
      metrics.add("request_count", 1, dimensions);
    } finally {
      const flushing = metrics.flush();
      if (executionCtx) {
        executionCtx.waitUntil(flushing);
      } else {
        await flushing;
      }
    }
  });
}
