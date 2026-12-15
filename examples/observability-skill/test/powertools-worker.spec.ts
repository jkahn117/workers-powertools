import { createExecutionContext, createMessageBatch, getQueueResult, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vite-plus/test";

import worker from "../src/powertools-worker.ts";
import { captureLines } from "./lines.ts";

async function postOrder(token: string, headers: Record<string, string> = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const request = new Request<unknown, IncomingRequestCfProperties>("http://example.com/orders", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ token, total: 4200 }),
  });
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

describe("powertools-worker: the logger and metrics without a framework", () => {
  it("writes one info line and one orderPlaced data point with the same request ID", async () => {
    const writeDataPoint = vi.spyOn(env.METRICS, "writeDataPoint");
    writeDataPoint.mockClear();
    const stop = captureLines();
    const response = await postOrder("tok_ok");
    const lines = stop();

    expect(response.status).toBe(201);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: "info",
      message: "Order placed",
      service: "orders-api",
      method: "POST",
      route: "/orders",
      status: 201,
      cart: { total: 4200 },
    });
    const requestId = String(lines[0]?.requestId);
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(writeDataPoint.mock.calls.map(([point]) => point)).toEqual([
      {
        indexes: ["orderPlaced"],
        blobs: ["shop", "orders-api", "orderPlaced", "Count", requestId, "card", "USD"],
        doubles: [1],
      },
    ]);
  });

  it("writes a declined card as a warning and records no metric", async () => {
    const writeDataPoint = vi.spyOn(env.METRICS, "writeDataPoint");
    writeDataPoint.mockClear();
    const stop = captureLines();
    const response = await postOrder("tok_declined", { "x-request-id": "req-declined" });
    const [line] = stop();

    expect(response.status).toBe(402);
    expect(line).toMatchObject({
      level: "warn",
      message: "Order not placed: card declined",
      requestId: "req-declined",
    });
    expect(writeDataPoint).not.toHaveBeenCalled();
  });

  it("writes a provider timeout as an error with why, fix and link", async () => {
    const stop = captureLines();
    const response = await postOrder("tok_timeout");
    const [line] = stop();

    expect(response.status).toBe(502);
    expect(line).toMatchObject({
      consoleMethod: "error",
      level: "error",
      message: "Payment failed",
      status: 502,
      error: {
        name: "Error",
        message: "Timed out after 5000 ms",
        why: "The payment provider did not answer within 5 seconds, so the card was not charged",
        fix: "Retry with the same Idempotency-Key; if it keeps failing, check the provider's status page",
        link: "https://status.example.com/payments",
      },
    });
  });

  it("writes one event per queue batch and retries the failed message", async () => {
    const batch = createMessageBatch("receipts", [
      { id: "m1", timestamp: new Date(), attempts: 1, body: { orderId: "o-1" } },
      { id: "m2", timestamp: new Date(), attempts: 1, body: { orderId: "" } },
    ]);
    const ctx = createExecutionContext();
    const stop = captureLines();
    await worker.queue(batch, env, ctx);
    const result = await getQueueResult(batch, ctx);
    const lines = stop();

    expect(result.explicitAcks).toEqual(["m1"]);
    expect(result.retryMessages.map((message) => message.msgId)).toEqual(["m2"]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: "warn",
      message: "Some receipts not sent; retrying them",
      operation: "sendReceipts",
      batch: { queue: "receipts", size: 2, failed: 1 },
    });
  });
});
