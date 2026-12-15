/**
 * The same wide event with @workers-powertools/logger, plus one business
 * metric with @workers-powertools/metrics, in a Worker with no framework.
 */
import { tracing } from "cloudflare:workers";
import { createLogger } from "@workers-powertools/logger";
import type { Logger } from "@workers-powertools/logger";
import { AnalyticsEngineBackend, createMetrics, defineMetrics, MetricUnit } from "@workers-powertools/metrics";
import type { Metrics } from "@workers-powertools/metrics";

import { CardDeclinedError, chargeCard } from "./payments.ts";

// Declared once at module scope. The order of dimensions is the Analytics
// Engine column order (blob6, blob7), so add new ones at the end.
const definitions = defineMetrics({
  orderPlaced: { unit: MetricUnit.Count, dimensions: ["paymentMethod", "currency"] },
});

export default {
  async fetch(request, env, ctx): Promise<Response> {
    // One logger and one recorder per request; nothing is shared between requests.
    const log = createLogger({ request, env, ctx });
    const metrics = createMetrics({
      definitions,
      backend: new AnalyticsEngineBackend({ binding: env.METRICS }),
      request,
      env,
      requestId: log.requestId,
    });
    let status = 500;
    try {
      const response = await placeOrder(request, log, metrics);
      status = response.status;
      return response;
    } catch (error) {
      log.error("Unhandled error", { error });
      return new Response("Internal Error", { status: 500 });
    } finally {
      log.emit({ status });
      // Written after the response is sent; flush() never rejects.
      ctx.waitUntil(metrics.flush());
    }
  },

  // One event per queue batch: name the unit of work with `operation`.
  async queue(batch, env, ctx): Promise<void> {
    const log = createLogger({ operation: "sendReceipts", env, ctx });
    let failed = 0;
    for (const message of batch.messages) {
      try {
        await sendReceipt(message.body);
        message.ack();
      } catch {
        failed++;
        message.retry();
      }
    }
    log.set({ batch: { queue: batch.queue, size: batch.messages.length, failed } });
    if (failed > 0) {
      log.warn("Some receipts not sent; retrying them");
    }
    log.emit();
  },
} satisfies ExportedHandler<Env, { orderId: string }>;

async function placeOrder(request: Request, log: Logger, metrics: Metrics<typeof definitions>): Promise<Response> {
  log.setRoute("/orders");
  const { token, total } = await request.json<{ token: string; total: number }>();
  log.set({ cart: { total } });
  try {
    // A custom span times the charge in the trace; the event records the outcome.
    const order = await tracing.enterSpan("chargeCard", (span) => {
      span.setAttribute("cart.total", total);
      return chargeCard(token, total);
    });
    log.set({ order: { id: order.id } });
    log.info("Order placed");
    metrics.add("orderPlaced", 1, { paymentMethod: order.paymentMethod, currency: order.currency });
    return Response.json(order, { status: 201 });
  } catch (error) {
    if (error instanceof CardDeclinedError) {
      // An expected business outcome, so a warning.
      log.warn("Order not placed: card declined");
      return Response.json({ error: "declined" }, { status: 402 });
    }
    log.error("Payment failed", {
      error,
      why: "The payment provider did not answer within 5 seconds, so the card was not charged",
      fix: "Retry with the same Idempotency-Key; if it keeps failing, check the provider's status page",
      link: "https://status.example.com/payments",
    });
    return Response.json({ error: "payment unavailable" }, { status: 502 });
  }
}

async function sendReceipt(body: { orderId: string }): Promise<void> {
  if (!body.orderId) {
    throw new Error("Message has no orderId");
  }
}
