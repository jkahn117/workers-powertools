/**
 * Hono Worker example — Simple Items API
 *
 * The same Items API as vanilla-worker, built with Hono.
 * Compare the DX: Hono middleware handles cross-cutting concerns while
 * a request-scoped logger accumulates context into one log line per request.
 *
 *   GET  /items              — list all items
 *   POST /items              — create an item (idempotent via Idempotency-Key header)
 *   GET  /items/:id          — get a single item
 *   POST /items/:id/archive  — archive an item; warns on HTTP 200 when it does not exist
 *   GET  /boom               — throws, to show the error event
 *
 * ─── POWERTOOLS INTEGRATION ──────────────────────────────────────────────────
 *
 * Logger  — injectLogger creates one logger per request as c.var.log and
 *           emits one JSON line after the handler, with route, status and
 *           durationMs. POWERTOOLS_SERVICE_NAME and POWERTOOLS_LOG_LEVEL are
 *           read from env.
 *
 * Metrics — injectMetrics creates one recorder per request as c.var.metrics
 *           and flushes it to the Analytics Engine dataset bound as
 *           env.METRICS after the response. Business metrics are declared
 *           once with defineMetrics. Registered after injectLogger, it uses
 *           the logger's requestId. Per-route request_duration and
 *           request_count are opt-in with requestMetrics: true; the logger
 *           line already carries route, status and durationMs.
 *
 * Idempotency — injectIdempotency applied per-route to POST /items only.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { Hono } from "hono";

import { defineMetrics, MetricUnit } from "@workers-powertools/metrics";
import { AnalyticsEngineBackend } from "@workers-powertools/metrics/analytics-engine";
import { injectIdempotency } from "@workers-powertools/hono/idempotency";
import { injectLogger } from "@workers-powertools/hono/logger";
import { injectMetrics } from "@workers-powertools/hono/metrics";
import type { LoggerVariables } from "@workers-powertools/hono/logger";
import type { MetricsVariables } from "@workers-powertools/hono/metrics";
import { IdempotencyConfig } from "@workers-powertools/idempotency";
import { KVPersistenceLayer } from "@workers-powertools/idempotency/kv";

export interface Env {
  // POWERTOOLS_SERVICE_NAME, POWERTOOLS_LOG_LEVEL, POWERTOOLS_METRICS_NAMESPACE
  // set as vars in wrangler.jsonc — applied automatically by the middleware.
  METRICS: AnalyticsEngineDataset;
  IDEMPOTENCY_KV: KVNamespace;
}

type Item = { id: string; name: string; createdAt: string };

// Each metric's dimensions are declared once, in a fixed order: that order is
// the Analytics Engine column layout (blob6 onward). Namespace and service
// come from POWERTOOLS_METRICS_NAMESPACE and POWERTOOLS_SERVICE_NAME.
const metricDefinitions = defineMetrics({
  itemCreated: { unit: MetricUnit.Count, dimensions: ["source"] },
});

// Lazily initialised on first request — env bindings unavailable at module scope.
let persistenceLayer: KVPersistenceLayer | undefined;

const idempotencyConfig = new IdempotencyConfig({
  eventKeyPath: "$",
  expiresAfterSeconds: 3600,
});

/**
 * ItemService encapsulates the business logic for the items resource.
 *
 * Methods are plain async functions — timing and context are captured
 * by the request's wide event instead of per-method spans.
 */
class ItemService {
  // In-memory store — replace with KV or D1 in production.
  private readonly store = new Map<string, Item>();

  async list(): Promise<Item[]> {
    return Array.from(this.store.values());
  }

  async create(name: string): Promise<Item> {
    const id = crypto.randomUUID();
    const item: Item = { id, name, createdAt: new Date().toISOString() };
    this.store.set(id, item);
    return item;
  }

  async getById(id: string): Promise<Item | undefined> {
    return this.store.get(id);
  }
}

const service = new ItemService();

const app = new Hono<{ Bindings: Env; Variables: LoggerVariables & MetricsVariables<typeof metricDefinitions> }>();

// ── Global middleware ────────────────────────────────────────────────────────
// Ordered: logger first (c.var.log available to everything downstream),
// then metrics, which reads c.var.log.requestId so data points and the log
// line share one request ID.
app.use(injectLogger());
app.use(
  injectMetrics({
    definitions: metricDefinitions,
    backend: (env: Env) => new AnalyticsEngineBackend({ binding: env.METRICS }),
  }),
);

// ── Routes ───────────────────────────────────────────────────────────────────

// GET /items
app.get("/items", async (c) => {
  const items = await service.list();
  c.var.log.set({ items: { count: items.length } });
  return c.json(items);
});

// POST /items — idempotency middleware guards this route only.
app.post(
  "/items",
  async (c, next) => {
    persistenceLayer ??= new KVPersistenceLayer({ binding: c.env.IDEMPOTENCY_KV });
    return injectIdempotency({ persistenceLayer, config: idempotencyConfig })(c, next);
  },
  async (c) => {
    const body = await c.req.json<{ name?: string }>();
    if (!body.name) {
      c.var.log.warn("Item not created: missing name");
      return c.json({ error: "Missing required field: name" }, 400);
    }
    const item = await service.create(body.name);
    c.var.metrics.add("itemCreated", 1, { source: "api" });
    c.var.log.set({ item: { id: item.id } });
    c.var.log.info("Item created");
    return c.json(item, 201);
  },
);

// GET /items/:id
app.get("/items/:id", async (c) => {
  const id = c.req.param("id");
  c.var.log.set({ item: { id } });
  const item = await service.getById(id);
  if (!item) {
    c.var.log.warn("Item not found");
    return c.json({ error: "Not Found" }, 404);
  }
  return c.json(item);
});

// POST /items/:id/archive — a business outcome that warrants WARN on HTTP 200.
// The request succeeded, but nothing was archived.
app.post("/items/:id/archive", async (c) => {
  const id = c.req.param("id");
  c.var.log.set({ item: { id } });
  if (!(await service.getById(id))) {
    c.var.log.warn("Item not archived: not found");
    return c.json({ archived: false });
  }
  c.var.log.info("Item archived");
  return c.json({ archived: true });
});

// GET /boom — throws, so injectLogger records the error from c.error.
app.get("/boom", () => {
  throw new Error("Simulated failure");
});

export default app;
