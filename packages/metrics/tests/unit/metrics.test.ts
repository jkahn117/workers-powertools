import { describe, it, expect, vi, afterEach } from "vite-plus/test";
import { createMetrics, defineMetrics } from "../../src/metrics";
import { MetricUnit } from "../../src/units";
import type { MetricContext, MetricEntry, MetricsBackend } from "../../src/types";

const definitions = defineMetrics({
  orderPlaced: { unit: MetricUnit.Count, dimensions: ["paymentMethod", "region"] },
  orderLatency: { unit: MetricUnit.Milliseconds, dimensions: ["route"] },
  heartbeat: { unit: MetricUnit.Count },
});

function recordingBackend(maxDataPoints?: number) {
  const batches: Array<{ entries: ReadonlyArray<MetricEntry>; context: MetricContext }> = [];
  const backend: MetricsBackend & { batches: typeof batches } = {
    batches,
    maxDataPoints,
    write(entries, context) {
      batches.push({ entries, context });
    },
  };
  return backend;
}

function request(headers: Record<string, string>) {
  return new Request("https://example.com", { headers });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("defineMetrics", () => {
  it("returns the definitions it was given", () => {
    expect(definitions.orderPlaced.dimensions).toEqual(["paymentMethod", "region"]);
  });

  it("rejects more than 15 dimensions", () => {
    const dimensions = Array.from({ length: 16 }, (_, index) => `d${index}`);
    expect(() => defineMetrics({ wide: { unit: MetricUnit.Count, dimensions } })).toThrow(/15 dimensions/);
  });

  it("rejects a dimension declared twice", () => {
    expect(() => defineMetrics({ twice: { unit: MetricUnit.Count, dimensions: ["route", "route"] } })).toThrow(
      /declares "route" twice/,
    );
  });

  it("rejects an empty metric name and one longer than 96 bytes", () => {
    expect(() => defineMetrics({ "": { unit: MetricUnit.Count } })).toThrow(/1 to 96 bytes/);
    expect(() => defineMetrics({ ["é".repeat(49)]: { unit: MetricUnit.Count } })).toThrow(/1 to 96 bytes/);
  });
});

describe("createMetrics / context", () => {
  it("defaults namespace and service", async () => {
    const backend = recordingBackend();
    const metrics = createMetrics({ definitions, backend });
    metrics.add("heartbeat", 1);
    await metrics.flush();
    expect(backend.batches[0]?.context).toEqual({
      namespace: "default_namespace",
      service: "service_undefined",
      requestId: "",
    });
  });

  it("reads namespace and service from env when not passed", async () => {
    const backend = recordingBackend();
    const env = { POWERTOOLS_METRICS_NAMESPACE: "shop", POWERTOOLS_SERVICE_NAME: "checkout" };
    const metrics = createMetrics({ definitions, backend, env });
    metrics.add("heartbeat", 1);
    await metrics.flush();
    expect(backend.batches[0]?.context).toMatchObject({ namespace: "shop", service: "checkout" });
  });

  it("prefers options over env", async () => {
    const backend = recordingBackend();
    const env = { POWERTOOLS_METRICS_NAMESPACE: "shop", POWERTOOLS_SERVICE_NAME: "checkout" };
    const metrics = createMetrics({ definitions, backend, env, namespace: "ns", service: "svc" });
    metrics.add("heartbeat", 1);
    await metrics.flush();
    expect(backend.batches[0]?.context).toMatchObject({ namespace: "ns", service: "svc" });
  });

  it("takes requestId from the option, then x-request-id, then cf-ray", async () => {
    const backend = recordingBackend();
    const ids = [
      createMetrics({ definitions, backend, requestId: "explicit", request: request({ "x-request-id": "header" }) }),
      createMetrics({ definitions, backend, request: request({ "x-request-id": "header", "cf-ray": "ray" }) }),
      createMetrics({ definitions, backend, request: request({ "cf-ray": "ray" }) }),
    ];
    for (const metrics of ids) {
      metrics.add("heartbeat", 1);
      await metrics.flush();
    }
    expect(backend.batches.map((batch) => batch.context.requestId)).toEqual(["explicit", "header", "ray"]);
  });
});

describe("createMetrics / declared dimensions", () => {
  it("writes every declared dimension in declared order, whatever order the call used", async () => {
    const backend = recordingBackend();
    const metrics = createMetrics({ definitions, backend });
    metrics.add("orderPlaced", 1, { paymentMethod: "card", region: "eu" });
    metrics.add("orderPlaced", 1, { region: "us", paymentMethod: "paypal" });
    await metrics.flush();
    expect(backend.batches[0]?.entries.map((entry) => entry.dimensions)).toEqual([
      [
        ["paymentMethod", "card"],
        ["region", "eu"],
      ],
      [
        ["paymentMethod", "paypal"],
        ["region", "us"],
      ],
    ]);
  });

  it("writes an empty string for a dimension the call left out", async () => {
    const backend = recordingBackend();
    const metrics = createMetrics({ definitions, backend });
    metrics.add("orderPlaced", 1, { region: "ap" });
    metrics.add("orderPlaced", 1);
    await metrics.flush();
    expect(backend.batches[0]?.entries.map((entry) => entry.dimensions)).toEqual([
      [
        ["paymentMethod", ""],
        ["region", "ap"],
      ],
      [
        ["paymentMethod", ""],
        ["region", ""],
      ],
    ]);
  });

  it("ignores an undeclared dimension and warns once per metric and key", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const backend = recordingBackend();
    const metrics = createMetrics({ definitions, backend });
    const undeclared = { region: "eu", coupon: "SAVE10" } as unknown as { region: string };
    metrics.add("orderPlaced", 1, undeclared);
    metrics.add("orderPlaced", 1, undeclared);
    await metrics.flush();
    expect(backend.batches[0]?.entries.map((entry) => entry.dimensions)).toEqual([
      [
        ["paymentMethod", ""],
        ["region", "eu"],
      ],
      [
        ["paymentMethod", ""],
        ["region", "eu"],
      ],
    ]);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toContain('"coupon" is not declared for metric "orderPlaced"');
  });

  it("drops an undeclared metric and warns once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const backend = recordingBackend();
    const metrics = createMetrics({ definitions, backend });
    const add = metrics.add as (name: string, value: number) => void;
    add("orderShipped", 1);
    add("orderShipped", 1);
    add("toString", 1);
    await metrics.flush();
    expect(backend.batches).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]?.[0]).toContain('Metric "orderShipped" is not declared');
  });

  it("fills declared dimensions from defaultDimensions, with call values winning", async () => {
    const backend = recordingBackend();
    const metrics = createMetrics({
      definitions,
      backend,
      defaultDimensions: { region: "eu", environment: "production" },
    });
    metrics.add("orderPlaced", 1, { paymentMethod: "card" });
    metrics.add("orderPlaced", 1, { region: "us" });
    metrics.add("orderLatency", 12);
    await metrics.flush();
    expect(backend.batches[0]?.entries.map((entry) => entry.dimensions)).toEqual([
      [
        ["paymentMethod", "card"],
        ["region", "eu"],
      ],
      [
        ["paymentMethod", ""],
        ["region", "us"],
      ],
      [["route", ""]],
    ]);
  });

  it("rejects undeclared metrics and dimensions at compile time", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const metrics = createMetrics({ definitions, backend: recordingBackend() });
    // @ts-expect-error -- orderShipped is not declared
    metrics.add("orderShipped", 1);
    // @ts-expect-error -- coupon is not declared for orderPlaced
    metrics.add("orderPlaced", 1, { coupon: "SAVE10" });
    // @ts-expect-error -- heartbeat declares no dimensions
    metrics.add("heartbeat", 1, { route: "/" });
    metrics.add("orderPlaced", 1, { region: "eu" });
  });

  it("passes the declared unit, the value and a timestamp", async () => {
    const backend = recordingBackend();
    const metrics = createMetrics({ definitions, backend });
    metrics.add("orderLatency", 142, { route: "/orders" });
    await metrics.flush();
    expect(backend.batches[0]?.entries[0]).toMatchObject({
      name: "orderLatency",
      unit: "Milliseconds",
      value: 142,
      timestamp: expect.any(Number),
    });
  });
});

describe("createMetrics / request scope", () => {
  it("keeps overlapping requests apart: entries, requestId and flush", async () => {
    const backend = recordingBackend();
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });

    async function handle(requestId: string, paymentMethod: string, gate?: Promise<void>) {
      const metrics = createMetrics({ definitions, backend, requestId });
      metrics.add("orderPlaced", 1, { paymentMethod });
      // Request B runs while request A awaits I/O.
      await gate;
      await metrics.flush();
    }

    const a = handle("req-A", "card", gateA);
    await handle("req-B", "paypal");
    releaseA();
    await a;

    const seen = backend.batches.flatMap(({ entries, context }) =>
      entries.map((entry) => `${entry.dimensions[0]?.[1]}:${context.requestId}`),
    );
    expect(seen).toEqual(["paypal:req-B", "card:req-A"]);
  });

  it("writes nothing when nothing was added", async () => {
    const backend = recordingBackend();
    await createMetrics({ definitions, backend }).flush();
    expect(backend.batches).toHaveLength(0);
  });

  it("does not write an entry twice when flush is called twice", async () => {
    const backend = recordingBackend();
    const metrics = createMetrics({ definitions, backend });
    metrics.add("heartbeat", 1);
    await metrics.flush();
    await metrics.flush();
    expect(backend.batches).toHaveLength(1);
  });
});

describe("createMetrics / data point limit", () => {
  it("drops data points past the backend's limit and warns once with the count", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const backend = recordingBackend(250);
    const metrics = createMetrics({ definitions, backend });
    for (let index = 0; index < 300; index++) {
      metrics.add("heartbeat", 1);
    }
    await metrics.flush();
    expect(backend.batches[0]?.entries).toHaveLength(250);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toContain("Dropped 50 data points");
    expect(warn.mock.calls[0]?.[0]).toContain("250");
  });

  it("counts the limit across flushes and reports only new drops", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const backend = recordingBackend(2);
    const metrics = createMetrics({ definitions, backend });
    metrics.add("heartbeat", 1);
    await metrics.flush();
    metrics.add("heartbeat", 1);
    metrics.add("heartbeat", 1);
    await metrics.flush();
    await metrics.flush();
    expect(backend.batches.map((batch) => batch.entries.length)).toEqual([1, 1]);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toContain("Dropped 1 data points");
  });

  it("has no limit when the backend sets none", async () => {
    const backend = recordingBackend();
    const metrics = createMetrics({ definitions, backend });
    for (let index = 0; index < 300; index++) {
      metrics.add("heartbeat", 1);
    }
    await metrics.flush();
    expect(backend.batches[0]?.entries).toHaveLength(300);
  });
});

describe("createMetrics / never throws", () => {
  it("resolves flush and warns when the backend throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const metrics = createMetrics({
      definitions,
      backend: {
        write() {
          throw new Error("boom");
        },
      },
    });
    metrics.add("heartbeat", 1);
    await expect(metrics.flush()).resolves.toBeUndefined();
    expect(warn.mock.calls[0]?.[0]).toContain("boom");
  });

  it("resolves flush and warns when the backend rejects", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const metrics = createMetrics({
      definitions,
      backend: { write: () => Promise.reject(new Error("down")) },
    });
    metrics.add("heartbeat", 1);
    await expect(metrics.flush()).resolves.toBeUndefined();
    expect(warn.mock.calls[0]?.[0]).toContain("down");
  });

  it("warns and drops when there is no backend", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const metrics = createMetrics({ definitions, backend: undefined });
    metrics.add("heartbeat", 1);
    await expect(metrics.flush()).resolves.toBeUndefined();
    expect(warn.mock.calls[0]?.[0]).toContain("No backend");
  });

  it("does not throw from add when a dimension value cannot be converted", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const backend = recordingBackend();
    const metrics = createMetrics({ definitions, backend });
    const hostile = {
      toString() {
        throw new Error("no string");
      },
    };
    expect(() => metrics.add("orderLatency", 1, { route: hostile as unknown as string })).not.toThrow();
    await metrics.flush();
    expect(backend.batches).toHaveLength(0);
    expect(warn.mock.calls[0]?.[0]).toContain("no string");
  });
});
