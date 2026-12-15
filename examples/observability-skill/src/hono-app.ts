/**
 * The same order endpoint in Hono: the middleware creates the logger and the
 * metrics recorder per request, and emits and flushes them after the handler.
 */
import { Hono } from "hono";
import { injectLogger, injectMetrics } from "@workers-powertools/hono";
import type { LoggerVariables, MetricsVariables } from "@workers-powertools/hono";
import { AnalyticsEngineBackend, defineMetrics, MetricUnit } from "@workers-powertools/metrics";

import { CardDeclinedError, chargeCard } from "./payments.ts";

const definitions = defineMetrics({
  orderPlaced: { unit: MetricUnit.Count, dimensions: ["paymentMethod", "currency"] },
});

const app = new Hono<{ Bindings: Env; Variables: LoggerVariables & MetricsVariables<typeof definitions> }>();

// injectLogger first, so injectMetrics writes the logger's requestId on each data point.
// The logger adds route, status and durationMs, and records an error the handler throws.
app.use(injectLogger());
app.use(
  injectMetrics({
    definitions,
    backend: (env: Env) => new AnalyticsEngineBackend({ binding: env.METRICS }),
  }),
);

app.post("/orders", async (c) => {
  const { token, total } = await c.req.json<{ token: string; total: number }>();
  c.var.log.set({ cart: { total } });
  try {
    const order = await chargeCard(token, total);
    c.var.log.set({ order: { id: order.id } });
    c.var.log.info("Order placed");
    c.var.metrics.add("orderPlaced", 1, { paymentMethod: order.paymentMethod, currency: order.currency });
    return c.json(order, 201);
  } catch (error) {
    if (error instanceof CardDeclinedError) {
      c.var.log.warn("Order not placed: card declined");
      return c.json({ error: "declined" }, 402);
    }
    // Recorded once, here, where the cause is known, and answered here. Rethrowing
    // as well would make Hono's default onError print the same failure again.
    c.var.log.error("Payment failed", {
      error,
      why: "The payment provider did not answer within 5 seconds, so the card was not charged",
      fix: "Retry with the same Idempotency-Key; if it keeps failing, check the provider's status page",
    });
    return c.json({ error: "payment unavailable" }, 502);
  }
});

export default app;
