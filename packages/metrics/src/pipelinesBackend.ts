import type { MetricContext, MetricEntry, MetricsBackend } from "./types";

/**
 * The part of a Basin Pipelines stream binding this backend uses. A typed
 * `Pipeline<Record>` binding, such as `cf workers types` generates for
 * `bindings.pipeline<Record>()`, satisfies it.
 */
export interface PipelineBinding {
  send(records: Array<Record<string, unknown>>): Promise<void>;
}

/** Options for `PipelinesBackend`. */
export interface PipelinesBackendOptions {
  /** The binding to the stream, such as `env.METRICS_STREAM`. */
  binding: PipelineBinding;
}

/**
 * Sends data points to a Basin Pipelines stream, one named-field record
 * per data point and one `send()` per flush. The record matches the
 * package's `schema.json`: `namespace`, `service`, `metric_name`,
 * `metric_unit`, `metric_value`, `timestamp`, `correlation_id` (the
 * requestId, left out when empty) and `dimensions` (a JSON object of the
 * declared dimensions, left out when the metric declares none).
 */
export class PipelinesBackend implements MetricsBackend {
  private readonly binding: PipelineBinding;

  constructor(options: PipelinesBackendOptions) {
    this.binding = options.binding;
  }

  async write(entries: ReadonlyArray<MetricEntry>, context: MetricContext): Promise<void> {
    if (!this.binding) {
      throw new Error(
        "Pipelines binding is undefined; add bindings.pipeline({ streamId }) to the Worker's env in cloudflare.config.ts.",
      );
    }
    const records = entries.map((entry) => {
      const record: Record<string, unknown> = {
        namespace: context.namespace,
        service: context.service,
        metric_name: entry.name,
        metric_unit: entry.unit,
        metric_value: entry.value,
        timestamp: new Date(entry.timestamp).toISOString(),
      };
      if (context.requestId) {
        record["correlation_id"] = context.requestId;
      }
      if (entry.dimensions.length > 0) {
        record["dimensions"] = Object.fromEntries(entry.dimensions);
      }
      return record;
    });
    await this.binding.send(records);
  }
}
