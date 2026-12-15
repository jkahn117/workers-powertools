import type { CreateMetricsOptions, MetricDefinitions, MetricEntry, Metrics } from "./types";

const PREFIX = "[workers-powertools/metrics]";

/** Analytics Engine takes 20 blobs; five hold namespace, service, metric, unit and requestId. */
const MAX_DIMENSIONS = 15;
/** Analytics Engine's index limit. The metric name is the index. */
const MAX_NAME_BYTES = 96;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Declares each metric's unit and dimensions once, at module scope. The
 * declared order of dimensions is the column order in Analytics Engine.
 *
 * Throws on a declaration that could not be written consistently: an empty
 * or over-long name, more than 15 dimensions, or a repeated dimension.
 * Those are configuration errors, so they surface when the Worker starts.
 */
export function defineMetrics<const D extends MetricDefinitions>(definitions: D): D {
  const encoder = new TextEncoder();
  for (const [name, { dimensions = [] }] of Object.entries(definitions)) {
    if (!name || encoder.encode(name).length > MAX_NAME_BYTES) {
      throw new TypeError(`${PREFIX} Metric name "${name}" must be 1 to ${MAX_NAME_BYTES} bytes.`);
    }
    if (dimensions.length > MAX_DIMENSIONS) {
      throw new TypeError(`${PREFIX} Metric "${name}" declares more than ${MAX_DIMENSIONS} dimensions.`);
    }
    for (const [index, dimension] of dimensions.entries()) {
      if (dimensions.indexOf(dimension) !== index) {
        throw new TypeError(`${PREFIX} Metric "${name}" declares "${dimension}" twice.`);
      }
    }
  }
  return definitions;
}

function readEnv(env: object | undefined, key: string): string | undefined {
  const value: unknown = env ? Object.getOwnPropertyDescriptor(env, key)?.value : undefined;
  return typeof value === "string" && value ? value : undefined;
}

/**
 * Creates a recorder for one unit of work: a request, a queue batch, a
 * cron run or a Durable Object call. `add()` buffers data points and
 * `flush()` writes them.
 *
 * Holds no module-scope state, so concurrent requests in one isolate never
 * see each other's data points or request ID. Neither method throws.
 */
export function createMetrics<const D extends MetricDefinitions>(options: CreateMetricsOptions<D>): Metrics<D> {
  const { definitions, backend, request, env, defaultDimensions } = options;
  const context = {
    namespace: options.namespace || readEnv(env, "POWERTOOLS_METRICS_NAMESPACE") || "default_namespace",
    service: options.service || readEnv(env, "POWERTOOLS_SERVICE_NAME") || "service_undefined",
    requestId: options.requestId || request?.headers.get("x-request-id") || request?.headers.get("cf-ray") || "",
  };
  const limit = backend?.maxDataPoints ?? Infinity;
  const pending: Array<MetricEntry> = [];
  const warned = new Set<string>();
  let accepted = 0;
  let dropped = 0;
  let reported = 0;

  function warnOnce(key: string, message: string): void {
    if (!warned.has(key)) {
      warned.add(key);
      console.warn(`${PREFIX} ${message}`);
    }
  }

  return {
    add(name, value, dimensions) {
      try {
        const definition = Object.hasOwn(definitions, name) ? definitions[name] : undefined;
        if (!definition) {
          warnOnce(name, `Metric "${name}" is not declared; data point dropped. Declare it in defineMetrics().`);
          return;
        }
        if (accepted >= limit) {
          dropped++;
          return;
        }
        const given: Readonly<Record<string, unknown>> = dimensions ?? {};
        const declared = definition.dimensions ?? [];
        for (const key of Object.keys(given)) {
          if (!declared.includes(key)) {
            warnOnce(`${name}\u0000${key}`, `Dimension "${key}" is not declared for metric "${name}"; ignored.`);
          }
        }
        pending.push({
          name,
          unit: definition.unit,
          value,
          dimensions: declared.map((key) => [key, String(given[key] ?? defaultDimensions?.[key] ?? "")] as const),
          timestamp: Date.now(),
        });
        accepted++;
      } catch (error) {
        warnOnce("\u0000add", `add() failed; data point dropped: ${errorMessage(error)}`);
      }
    },

    async flush() {
      if (dropped > reported) {
        console.warn(
          `${PREFIX} Dropped ${dropped - reported} data points over the backend's limit of ${limit} per invocation.`,
        );
        reported = dropped;
      }
      if (pending.length === 0) {
        return;
      }
      const batch = pending.splice(0);
      if (!backend) {
        console.warn(`${PREFIX} No backend; ${batch.length} data points dropped.`);
        return;
      }
      try {
        await backend.write(batch, context);
      } catch (error) {
        console.warn(
          `${PREFIX} Backend write failed for a batch of ${batch.length} data points: ${errorMessage(error)}`,
        );
      }
    },
  };
}
