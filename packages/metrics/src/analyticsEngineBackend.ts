import type { MetricContext, MetricEntry, MetricsBackend } from "./types";

/** Options for `AnalyticsEngineBackend`. */
export interface AnalyticsEngineBackendOptions {
  /** The Analytics Engine dataset binding, such as `env.METRICS`. */
  binding: AnalyticsEngineDataset;
}

/**
 * Writes each data point to Workers Analytics Engine with a fixed layout:
 *
 * - `index1`: metric name (the sampling key)
 * - `blob1` namespace, `blob2` service, `blob3` metric name, `blob4` unit,
 *   `blob5` requestId
 * - `blob6` onward: the metric's declared dimensions, in declared order,
 *   `""` where a call left one out
 * - `double1`: the value
 *
 * Analytics Engine accepts 250 data points per invocation, so
 * `maxDataPoints` is 250.
 */
export class AnalyticsEngineBackend implements MetricsBackend {
  readonly maxDataPoints = 250;
  private readonly binding: AnalyticsEngineDataset;

  constructor(options: AnalyticsEngineBackendOptions) {
    this.binding = options.binding;
  }

  write(entries: ReadonlyArray<MetricEntry>, context: MetricContext): void {
    if (!this.binding) {
      throw new Error(
        "Analytics Engine binding is undefined; add bindings.analyticsEngineDataset() to the Worker's env in cloudflare.config.ts.",
      );
    }
    let rejected = 0;
    let firstError: unknown;
    for (const entry of entries) {
      try {
        this.binding.writeDataPoint({
          indexes: [entry.name],
          blobs: [
            context.namespace,
            context.service,
            entry.name,
            entry.unit,
            context.requestId,
            ...entry.dimensions.map(([, value]) => value),
          ],
          doubles: [entry.value],
        });
      } catch (error) {
        rejected++;
        firstError ??= error;
      }
    }
    if (rejected > 0) {
      const reason = firstError instanceof Error ? firstError.message : String(firstError);
      throw new Error(`Analytics Engine rejected ${rejected} of ${entries.length} data points: ${reason}`);
    }
  }
}
