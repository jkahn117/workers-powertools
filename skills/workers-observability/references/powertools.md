# Wide events and metrics with @workers-powertools

Read this when the project uses, or will use, `@workers-powertools/logger`, `@workers-powertools/metrics` or `@workers-powertools/hono`. Each package's `README.md` (in `node_modules/@workers-powertools/<package>/`, or on npm) lists every option.

## What the logger does for the rules in SKILL.md

- One `createLogger({ request, env, ctx })` per unit of work. `log.set()` adds fields; `log.info()`, `log.warn()` and `log.error()` record an outcome; `log.emit()` writes the one line, and later calls are ignored.
- It fills `service`, `requestId`, `traceId`, `method`, `path` and `durationMs`, and resolves `level` and `message` from the outcomes recorded. `log.setRoute()` and `emit({ status })` add the rest.
- `log.error(message, { error, why, fix, link })` writes all four under one `error` object.
- `sampleRate` keeps that share of events and every `error` event.
- `redact: createRedactor()` from `@workers-powertools/logger/redact` replaces card numbers, emails, IPv4 addresses and JWTs before the line is written.
- It catches its own failures: an event that cannot be serialised is written as its reserved scalar fields plus `logError`.

## A plain Worker

`requestId: log.requestId` gives the metric's data points the logger's request ID, including a generated one. The queue handler writes one event per batch with `operation`.

<!-- source: examples/observability-skill/src/powertools-worker.ts -->

```typescript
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
```

`chargeCard` and `CardDeclinedError` stand in for a payment client.

## Hono

`injectLogger` creates the logger as `c.var.log` and writes the event after the handler, with `route` set to the template of the route that answered and `status` from the response. It records an error the handler throws, once: when the handler recorded that same error with `c.var.log.error()` and rethrew it, the handler's record, with its `why` and `fix`, is the one kept. `injectMetrics` creates `c.var.metrics` and flushes it through `ctx.waitUntil()`. Register `injectLogger` first so data points carry the logger's request ID.

<!-- source: examples/observability-skill/src/hono-app.ts -->

```typescript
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
```

With a streaming response, `injectLogger` writes the event when the handler returns the `Response`, so `durationMs` ends when the handler returns, before the body has streamed.
