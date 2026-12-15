import { env } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";

import { recordOrderPlaced } from "../src/plain-metric.ts";

it("plain-metric: writes one data point with a fixed blob order", () => {
  const writeDataPoint = vi.spyOn(env.ORDER_METRICS, "writeDataPoint");
  recordOrderPlaced(env.ORDER_METRICS, { paymentMethod: "card", currency: "USD", total: 4200 });

  expect(writeDataPoint.mock.calls).toEqual([[{ indexes: ["orderPlaced"], blobs: ["card", "USD"], doubles: [4200] }]]);
});
