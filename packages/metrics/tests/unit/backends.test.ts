import { describe, it, expect, vi } from "vite-plus/test";
import { AnalyticsEngineBackend } from "../../src/analyticsEngineBackend";
import { PipelinesBackend } from "../../src/pipelinesBackend";
import { createMetrics, defineMetrics } from "../../src/metrics";
import { MetricUnit } from "../../src/units";
import type { MetricsBackend } from "../../src/types";
import type { Pipeline } from "cloudflare:pipelines";

const definitions = defineMetrics({
  orderPlaced: { unit: MetricUnit.Count, dimensions: ["paymentMethod", "region"] },
  heartbeat: { unit: MetricUnit.Count },
});

function fakeDataset() {
  const points: Array<AnalyticsEngineDataPoint> = [];
  return {
    points,
    binding: { writeDataPoint: vi.fn((point?: AnalyticsEngineDataPoint) => void points.push(point ?? {})) },
  };
}

describe("AnalyticsEngineBackend", () => {
  it("writes the fixed columns, then each declared dimension in declared order", async () => {
    const { points, binding } = fakeDataset();
    const metrics = createMetrics({
      definitions,
      backend: new AnalyticsEngineBackend({ binding }),
      namespace: "shop",
      service: "checkout",
      requestId: "req-1",
    });
    metrics.add("orderPlaced", 1, { paymentMethod: "card", region: "eu" });
    metrics.add("orderPlaced", 1, { region: "us", paymentMethod: "paypal" });
    metrics.add("orderPlaced", 1, { region: "ap" });
    await metrics.flush();

    expect(points).toEqual([
      {
        indexes: ["orderPlaced"],
        blobs: ["shop", "checkout", "orderPlaced", "Count", "req-1", "card", "eu"],
        doubles: [1],
      },
      {
        indexes: ["orderPlaced"],
        blobs: ["shop", "checkout", "orderPlaced", "Count", "req-1", "paypal", "us"],
        doubles: [1],
      },
      {
        indexes: ["orderPlaced"],
        blobs: ["shop", "checkout", "orderPlaced", "Count", "req-1", "", "ap"],
        doubles: [1],
      },
    ]);
  });

  it("caps each unit of work at 250 data points", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { binding } = fakeDataset();
    const metrics = createMetrics({ definitions, backend: new AnalyticsEngineBackend({ binding }) });
    for (let index = 0; index < 260; index++) {
      metrics.add("heartbeat", 1);
    }
    await metrics.flush();
    expect(binding.writeDataPoint).toHaveBeenCalledTimes(250);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("writes the other points when one is rejected, then reports the rejection", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    const binding = {
      writeDataPoint: vi.fn(() => {
        calls++;
        if (calls === 1) {
          throw new Error("blobs too large");
        }
      }),
    };
    const metrics = createMetrics({ definitions, backend: new AnalyticsEngineBackend({ binding }) });
    metrics.add("heartbeat", 1);
    metrics.add("heartbeat", 1);
    await expect(metrics.flush()).resolves.toBeUndefined();
    expect(binding.writeDataPoint).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]?.[0]).toContain("rejected 1 of 2 data points: blobs too large");
    warn.mockRestore();
  });

  it("warns and drops when the binding is missing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const binding = undefined as unknown as AnalyticsEngineDataset;
    const metrics = createMetrics({ definitions, backend: new AnalyticsEngineBackend({ binding }) });
    metrics.add("heartbeat", 1);
    await expect(metrics.flush()).resolves.toBeUndefined();
    expect(warn.mock.calls[0]?.[0]).toContain("binding is undefined");
    warn.mockRestore();
  });
});

function fakePipeline() {
  const sent: Array<Record<string, unknown>> = [];
  return {
    sent,
    binding: { send: vi.fn(async (records: Array<Record<string, unknown>>) => void sent.push(...records)) },
  };
}

describe("PipelinesBackend", () => {
  it("sends one named-field record per data point in a single send", async () => {
    const { sent, binding } = fakePipeline();
    const metrics = createMetrics({
      definitions,
      backend: new PipelinesBackend({ binding }),
      namespace: "shop",
      service: "checkout",
      requestId: "req-1",
    });
    metrics.add("orderPlaced", 1, { region: "eu" });
    metrics.add("heartbeat", 1);
    await metrics.flush();

    expect(binding.send).toHaveBeenCalledOnce();
    expect(sent).toEqual([
      {
        namespace: "shop",
        service: "checkout",
        metric_name: "orderPlaced",
        metric_unit: "Count",
        metric_value: 1,
        timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        correlation_id: "req-1",
        dimensions: { paymentMethod: "", region: "eu" },
      },
      {
        namespace: "shop",
        service: "checkout",
        metric_name: "heartbeat",
        metric_unit: "Count",
        metric_value: 1,
        timestamp: expect.any(String),
        correlation_id: "req-1",
      },
    ]);
  });

  it("leaves out correlation_id when there is no requestId", async () => {
    const { sent, binding } = fakePipeline();
    const metrics = createMetrics({ definitions, backend: new PipelinesBackend({ binding }) });
    metrics.add("heartbeat", 1);
    await metrics.flush();
    expect(sent[0]).not.toHaveProperty("correlation_id");
  });

  it("accepts a typed Pipeline binding, as cf workers types generates", () => {
    type MetricsStreamRecord = { metric_name: string; metric_value: number; dimensions?: Record<string, unknown> };
    const typed: Pipeline<MetricsStreamRecord> = { send: async () => {} };
    expect(new PipelinesBackend({ binding: typed })).toBeInstanceOf(PipelinesBackend);
  });

  it("has no data point limit", () => {
    const backend: MetricsBackend = new PipelinesBackend({ binding: fakePipeline().binding });
    expect(backend.maxDataPoints).toBeUndefined();
  });

  it("warns and drops when send rejects", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const binding = { send: () => Promise.reject(new Error("stream unavailable")) };
    const metrics = createMetrics({ definitions, backend: new PipelinesBackend({ binding }) });
    metrics.add("heartbeat", 1);
    await expect(metrics.flush()).resolves.toBeUndefined();
    expect(warn.mock.calls[0]?.[0]).toContain("stream unavailable");
    warn.mockRestore();
  });

  it("warns and drops when the binding is missing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const binding = undefined as unknown as { send: () => Promise<void> };
    const metrics = createMetrics({ definitions, backend: new PipelinesBackend({ binding }) });
    metrics.add("heartbeat", 1);
    await expect(metrics.flush()).resolves.toBeUndefined();
    expect(warn.mock.calls[0]?.[0]).toContain("binding is undefined");
    warn.mockRestore();
  });
});
