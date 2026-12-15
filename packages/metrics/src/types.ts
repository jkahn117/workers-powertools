import type { MetricUnit } from "./units";

/** One metric's declaration: its unit and the dimensions it records, in a fixed order. */
export interface MetricDefinition {
  readonly unit: MetricUnit;
  /**
   * Dimension names in the order they are written. Analytics Engine stores
   * them positionally, so this order is the column layout: append new
   * dimensions at the end, never reorder or remove one. At most 15.
   */
  readonly dimensions?: ReadonlyArray<string>;
}

/** Metric declarations keyed by metric name. */
export type MetricDefinitions = Readonly<Record<string, MetricDefinition>>;

/** The dimensions `add()` accepts for one metric: any subset of its declared names. */
export type DimensionsOf<M extends MetricDefinition> = M extends { readonly dimensions: ReadonlyArray<infer K> }
  ? { readonly [P in K & string]?: string }
  : { readonly [key: string]: never };

/** Values shared by every data point of one unit of work. */
export interface MetricContext {
  /** Groups related metrics, such as an application name. */
  namespace: string;
  /** The service that recorded the metrics. */
  service: string;
  /**
   * The request ID from the `requestId` option, `x-request-id` or `cf-ray`,
   * cut to its first 128 characters; empty when there is none.
   */
  requestId: string;
}

/** One recorded data point, as passed to a backend. */
export interface MetricEntry {
  name: string;
  unit: MetricUnit;
  value: number;
  /**
   * Every declared dimension as `[name, value]`, in declared order. A
   * dimension the call left out has the value `""`.
   */
  dimensions: ReadonlyArray<readonly [name: string, value: string]>;
  /** Milliseconds since the epoch when `add()` was called. */
  timestamp: number;
}

/**
 * Where data points are written. Implement it to add a destination.
 * `write` may throw or reject: `flush()` catches the failure, warns and
 * drops the batch.
 */
export interface MetricsBackend {
  /** Most data points one unit of work may write. Later ones are dropped with a warning. */
  readonly maxDataPoints?: number;
  write(entries: ReadonlyArray<MetricEntry>, context: MetricContext): void | Promise<void>;
}

/** Options for `createMetrics`. */
export interface CreateMetricsOptions<D extends MetricDefinitions> {
  /** The object `defineMetrics` returned, unchanged. Any other object has every data point dropped. */
  definitions: D;
  /** Where to write. Without one, `flush()` warns and drops the data points. */
  backend: MetricsBackend | undefined;
  /** Falls back to `env.POWERTOOLS_METRICS_NAMESPACE`, then `"default_namespace"`. */
  namespace?: string;
  /** Falls back to `env.POWERTOOLS_SERVICE_NAME`, then `"service_undefined"`. */
  service?: string;
  /** Incoming request. Supplies `requestId` from `x-request-id`, then `cf-ray`. */
  request?: Request;
  /**
   * Overrides the request ID taken from headers. Pass the logger's
   * `log.requestId` so metrics and log lines share one ID. Cut to 128
   * characters.
   */
  requestId?: string;
  /** Worker bindings. Read for `POWERTOOLS_METRICS_NAMESPACE` and `POWERTOOLS_SERVICE_NAME`. */
  env?: object;
  /** Values for declared dimensions that a call leaves out. Ignored for metrics that do not declare the key. */
  defaultDimensions?: Readonly<Record<string, string>>;
}

/** Records data points for one unit of work. Create one per request. */
export interface Metrics<D extends MetricDefinitions> {
  /** Records one data point. `value` must be a finite number. Never throws; misuse warns once and is dropped. */
  add<N extends keyof D & string>(name: N, value: number, dimensions?: DimensionsOf<D[N]>): void;
  /** Writes the recorded data points. Never rejects. Pass it to `ctx.waitUntil()`. */
  flush(): Promise<void>;
}
