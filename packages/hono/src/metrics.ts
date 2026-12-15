import { createMiddleware } from "hono/factory";
import { createMetrics, defineMetrics, MetricUnit } from "@workers-powertools/metrics";
import type { CreateMetricsOptions, MetricDefinitions, Metrics, MetricsBackend } from "@workers-powertools/metrics";
import type { LoggerVariables } from "./logger";
import { executionContextOf, handlerRoutePath, traceRoutes } from "./context";

/** The metrics `injectMetrics` records when `requestMetrics` is true. Their names are then reserved. */
const requestMetricDefinitions = defineMetrics({
  request_duration: { unit: MetricUnit.Milliseconds, dimensions: ["route", "method", "status"] },
  request_count: { unit: MetricUnit.Count, dimensions: ["route", "method", "status"] },
});

/** Stands in for `definitions` when it is left out; `createMetrics` accepts only `defineMetrics` results. */
const noDefinitions = defineMetrics({});

/** Data points held back from the handler's recorder so the two request metrics always fit. */
const RESERVED_DATA_POINTS = Object.keys(requestMetricDefinitions).length;

/** Hono variables set by `injectMetrics`. Pass the type of your `defineMetrics` result. */
export interface MetricsVariables<D extends MetricDefinitions = Record<never, never>> {
  metrics: Metrics<D>;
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
  /** Builds the backend from the request's bindings, such as `(env: Env) => new AnalyticsEngineBackend({ binding: env.METRICS }) }`. */
  backend: (env: B) => MetricsBackend;
  /**
   * Also record `request_duration` and `request_count` with `route`,
   * `method` and `status`. Off by default: the Workers dashboard already
   * reports request counts and latency, and `injectLogger` writes route,
   * status and duration on every event. When on, two data points of the
   * backend's limit are kept for them.
   */
  requestMetrics?: boolean;
}

const PREFIX = "[workers-powertools/hono]";

/**
 * Hono middleware that creates one metrics recorder per request as
 * `c.var.metrics` and flushes it through `ctx.waitUntil()` after the
 * handler. Without an `ExecutionContext` (under `app.request()`) it awaits
 * the flush instead.
 *
 * With `requestMetrics: true` it also records `request_duration` and
 * `request_count` with `route`, `method` and `status`. `route` is the
 * template of the route whose handler answered, resolved as in
 * `injectLogger`, or the constant `/*` when none did, never the raw path.
 *
 * The request ID is `c.var.log.requestId` when `injectLogger` is registered
 * before this middleware, so metrics and log lines share it; otherwise
 * `x-request-id`, then `cf-ray`. A failing backend or backend factory warns
 * and never affects the response.
 *
 * Throws when `requestMetrics` is true and `definitions` declares
 * `request_duration` or `request_count`.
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
  const { definitions: declared, backend: buildBackend, requestMetrics, ...rest } = options;
  // D defaults to Record<never, never>, which an empty declaration satisfies; a caller
  // who names D but passes no definitions can add nothing that would be written anyway.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const definitions = declared ?? (noDefinitions as D);
  if (requestMetrics) {
    for (const name of Object.keys(requestMetricDefinitions)) {
      if (Object.hasOwn(definitions, name)) {
        throw new TypeError(`${PREFIX} "${name}" is recorded by injectMetrics; give your metric another name.`);
      }
    }
  }

  function backendFor(env: B): MetricsBackend | undefined {
    try {
      return buildBackend(env);
    } catch (error) {
      console.warn(
        `${PREFIX} The metrics backend factory threw: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }

  // `log` is typed optional so the request ID can come from injectLogger when it ran first.
  return createMiddleware<{ Bindings: B; Variables: MetricsVariables<D> & Partial<LoggerVariables> }>(
    async (c, next) => {
      const backend = backendFor(c.env);
      const shared = { ...rest, backend, request: c.req.raw, requestId: c.var.log?.requestId, env: c.env };
      const limit = backend?.maxDataPoints;
      const recorder = createMetrics({
        ...shared,
        definitions,
        // Hold back room for the request metrics, which have their own recorder.
        backend:
          requestMetrics && backend && limit !== undefined
            ? {
                maxDataPoints: limit - RESERVED_DATA_POINTS,
                write: (entries, context) => backend.write(entries, context),
              }
            : backend,
      });
      let flushed = false;
      let warnedLate = false;
      c.set("metrics", {
        add(...args) {
          if (!flushed) {
            recorder.add(...args);
          } else if (!warnedLate) {
            warnedLate = true;
            console.warn(`${PREFIX} metrics.add() called after injectMetrics flushed; data point dropped.`);
          }
        },
        flush: () => recorder.flush(),
      });

      const startTime = Date.now();
      const executionCtx = executionContextOf(c);
      traceRoutes(c);

      let status = "500";
      try {
        await next();
        status = String(c.res.status);
      } finally {
        // Also runs when next() rejects, as on Hono 4 for a thrown value that
        // is not an Error: the handler's points are flushed, the request is
        // recorded as a 500, and the value is rethrown unchanged.
        flushed = true;
        const flushes = [recorder.flush()];
        if (requestMetrics) {
          const requestRecorder = createMetrics({ ...shared, definitions: requestMetricDefinitions });
          const dimensions = { route: handlerRoutePath(c) ?? "/*", method: c.req.method, status };
          requestRecorder.add("request_duration", Date.now() - startTime, dimensions);
          requestRecorder.add("request_count", 1, dimensions);
          flushes.push(requestRecorder.flush());
        }
        const flushing = Promise.all(flushes).then(() => {});
        if (executionCtx) {
          executionCtx.waitUntil(flushing);
        } else {
          await flushing;
        }
      }
    },
  );
}
