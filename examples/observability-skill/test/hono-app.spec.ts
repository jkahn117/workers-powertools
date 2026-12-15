import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vite-plus/test";

import app from "../src/hono-app.ts";
import { captureLines } from "./lines.ts";

async function postOrder(token: string, headers: Record<string, string> = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const request = new Request("http://example.com/orders", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ token, total: 4200 }),
  });
  const response = await app.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

describe("hono-app: the same endpoint with the Hono middleware", () => {
  it("writes one info line with the route template and one data point with its request ID", async () => {
    const writeDataPoint = vi.spyOn(env.METRICS, "writeDataPoint");
    writeDataPoint.mockClear();
    const stop = captureLines();
    const response = await postOrder("tok_ok", { "x-request-id": "req-hono" });
    const lines = stop();

    expect(response.status).toBe(201);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: "info",
      message: "Order placed",
      requestId: "req-hono",
      route: "/orders",
      status: 201,
      cart: { total: 4200 },
    });
    expect(writeDataPoint.mock.calls[0]?.[0]?.blobs).toEqual([
      "shop",
      "orders-api",
      "orderPlaced",
      "Count",
      "req-hono",
      "card",
      "USD",
    ]);
  });

  it("writes a declined card as a warning", async () => {
    const stop = captureLines();
    const response = await postOrder("tok_declined");
    const [line] = stop();

    expect(response.status).toBe(402);
    expect(line).toMatchObject({ level: "warn", message: "Order not placed: card declined", status: 402 });
  });

  it("records a provider timeout once, with why and fix", async () => {
    const stop = captureLines();
    const response = await postOrder("tok_timeout");
    const lines = stop();

    expect(response.status).toBe(502);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: "error",
      message: "Payment failed",
      status: 502,
      error: {
        message: "Timed out after 5000 ms",
        why: "The payment provider did not answer within 5 seconds, so the card was not charged",
        fix: "Retry with the same Idempotency-Key; if it keeps failing, check the provider's status page",
      },
    });
  });
});
