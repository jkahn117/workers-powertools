/**
 * Vanilla Worker example — Simple Items API
 *
 * Demonstrates Workers Powertools without a framework.
 * The API has three routes handled via manual URL routing:
 *
 *   GET  /items        — list all items
 *   POST /items        — create an item (idempotent via Idempotency-Key header)
 *   GET  /items/:id    — get a single item
 *
 * ─── POWERTOOLS INTEGRATION ──────────────────────────────────────────────────
 *
 * Logger  — createLogger({ request, env, ctx }) at the start of each request
 *           gives that request its own logger. Handlers add fields and an
 *           outcome; emit() in the finally block writes one JSON line.
 *
 * Metrics — defineMetrics declares each metric's dimensions once, in a fixed
 *           order. createMetrics({ request, env }) gives each request its own
 *           recorder; flush() in the finally block writes the data points to
 *           the Analytics Engine dataset bound as env.METRICS.
 *
 * Idempotency — makeIdempotent() wraps item creation so duplicate POSTs
 *               with the same Idempotency-Key header return the stored result.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { createLogger } from "@workers-powertools/logger";
import type { Logger } from "@workers-powertools/logger";
import { AnalyticsEngineBackend, createMetrics, defineMetrics, MetricUnit } from "@workers-powertools/metrics";
import type { Metrics } from "@workers-powertools/metrics";
import {
  makeIdempotent,
  IdempotencyConfig,
  IdempotencyConflictError,
  IdempotencyPayloadMismatchError,
  IdempotencyResultNotStoredError,
} from "@workers-powertools/idempotency";
import { KVPersistenceLayer } from "@workers-powertools/idempotency/kv";

export interface Env {
  // POWERTOOLS_SERVICE_NAME, POWERTOOLS_LOG_LEVEL, POWERTOOLS_METRICS_NAMESPACE
  // are text bindings in cloudflare.config.ts. The logger and metrics read them from env.
  METRICS: AnalyticsEngineDataset;
  IDEMPOTENCY_KV: KVNamespace;
}

type Item = { id: string; name: string; createdAt: string };
type CreateItemEvent = { idempotencyKey: string; name: string };

// Declared once at module scope; nothing here changes per request. The order
// of each metric's dimensions is its Analytics Engine column layout.
const metricDefinitions = defineMetrics({
  itemCreated: { unit: MetricUnit.Count, dimensions: ["source"] },
});
type ItemMetrics = Metrics<typeof metricDefinitions>;

// Lazily initialised on first request — env bindings unavailable at module scope.
let persistenceLayer: KVPersistenceLayer | undefined;

const idempotencyConfig = new IdempotencyConfig({
  eventKeyPath: "idempotencyKey",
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

  async list(): Promise<Array<Item>> {
    return Array.from(this.store.values());
  }

  async create(event: CreateItemEvent): Promise<Item> {
    const id = crypto.randomUUID();
    const item: Item = { id, name: event.name, createdAt: new Date().toISOString() };
    this.store.set(id, item);
    return item;
  }

  async getById(id: string): Promise<Item | undefined> {
    return this.store.get(id);
  }
}

const service = new ItemService();

/** Manual routing. Each branch sets the route template and its outcome on `log`. */
async function route(
  request: Request,
  method: string,
  path: string,
  env: Env,
  log: Logger,
  metrics: ItemMetrics,
): Promise<Response> {
  if (method === "GET" && path === "/items") {
    log.setRoute("/items");
    const items = await service.list();
    log.set({ items: { count: items.length } });
    return Response.json(items);
  }

  if (method === "POST" && path === "/items") {
    log.setRoute("/items");
    const body = await request.json<{ name?: string }>();
    if (!body.name) {
      log.warn("Item not created: missing name");
      return new Response("Missing required field: name", { status: 400 });
    }
    persistenceLayer ??= new KVPersistenceLayer({ binding: env.IDEMPOTENCY_KV });
    const idempotencyKey = request.headers.get("Idempotency-Key") ?? body.name;
    // Wrapped per request so the function records to this request's metrics.
    // A replay returns the stored item without running it, so it is not counted twice.
    const createItem = makeIdempotent(
      async (event: CreateItemEvent) => {
        const created = await service.create(event);
        metrics.add("itemCreated", 1, { source: "api" });
        return created;
      },
      { persistenceLayer, config: idempotencyConfig },
    );
    let item: Item;
    try {
      item = await createItem({ idempotencyKey, name: body.name });
    } catch (error) {
      // The bodies carry the same `code` values as the Hono middleware, so clients can branch on them.
      // A duplicate of a request still running: the client should retry later with the same key.
      if (error instanceof IdempotencyConflictError) {
        log.warn("Item not created: a request with this key is in progress");
        return Response.json(
          { error: "A request with this Idempotency-Key is already being processed", code: "idempotency_in_progress" },
          { status: 409 },
        );
      }
      // The first request created the item, but its result could not be stored. The client must
      // stop retrying: the request succeeded.
      if (error instanceof IdempotencyResultNotStoredError) {
        log.warn("Item not created again: the first request completed, but its result was not stored");
        return Response.json(
          {
            error: "A request with this Idempotency-Key already completed, but its response was not stored",
            code: "idempotency_response_not_stored",
          },
          { status: 409 },
        );
      }
      // Only with payloadValidationEnabled: the key was used for a different item.
      if (error instanceof IdempotencyPayloadMismatchError) {
        log.warn("Item not created: key reused with a different payload");
        return Response.json(
          {
            error: "This Idempotency-Key was already used with a different request",
            code: "idempotency_request_mismatch",
          },
          { status: 422 },
        );
      }
      throw error;
    }
    log.set({ item: { id: item.id } });
    log.info("Item created");
    return Response.json(item, { status: 201 });
  }

  const itemMatch = path.match(/^\/items\/([^/]+)$/);
  if (method === "GET" && itemMatch) {
    log.setRoute("/items/:id");
    const id = itemMatch[1] ?? "";
    log.set({ item: { id } });
    const item = await service.getById(id);
    if (!item) {
      log.warn("Item not found");
      return new Response("Not Found", { status: 404 });
    }
    return Response.json(item);
  }

  return new Response("Not Found", { status: 404 });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const { method } = request;
    const path = url.pathname;

    // One logger and one metrics recorder per request. Nothing is shared between requests.
    const log = createLogger({ request, env, ctx });
    // requestId: log.requestId gives the data points the logger's ID, including the
    // UUID it generates when the request has no x-request-id or cf-ray header.
    const metrics = createMetrics({
      definitions: metricDefinitions,
      backend: new AnalyticsEngineBackend({ binding: env.METRICS }),
      request,
      env,
      requestId: log.requestId,
    });

    let response: Response | undefined;
    try {
      response = await route(request, method, path, env, log, metrics);
      return response;
    } catch (error) {
      log.error("Unhandled error", { error });
      response = new Response("Internal Server Error", { status: 500 });
      return response;
    } finally {
      log.emit({ status: response?.status });
      ctx.waitUntil(metrics.flush());
    }
  },
} satisfies ExportedHandler<Env>;
