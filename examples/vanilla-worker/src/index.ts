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
 * Metrics — PipelinesBackend writes named-field JSON records to Cloudflare
 *           Pipelines → R2/Iceberg, queryable by column name via R2 SQL.
 *
 * Idempotency — makeIdempotent() wraps ItemService.create so duplicate POSTs
 *               with the same Idempotency-Key header return the stored result.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { createLogger } from "@workers-powertools/logger";
import type { Logger } from "@workers-powertools/logger";
import { Metrics, MetricUnit, PipelinesBackend } from "@workers-powertools/metrics";
import type { PipelineBinding } from "@workers-powertools/metrics";
import {
  makeIdempotent,
  IdempotencyConfig,
  IdempotencyConflictError,
  IdempotencyPayloadMismatchError,
} from "@workers-powertools/idempotency";
import { KVPersistenceLayer } from "@workers-powertools/idempotency/kv";

export interface Env {
  // POWERTOOLS_SERVICE_NAME, POWERTOOLS_LOG_LEVEL, POWERTOOLS_METRICS_NAMESPACE
  // are set as vars in wrangler.jsonc. The logger reads them from env.
  METRICS_PIPELINE: PipelineBinding;
  IDEMPOTENCY_KV: KVNamespace;
}

type Item = { id: string; name: string; createdAt: string };
type CreateItemEvent = { idempotencyKey: string; name: string };

// namespace resolved from env vars at runtime.
const metrics = new Metrics();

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

  async list(): Promise<Item[]> {
    return Array.from(this.store.values());
  }

  async create(event: CreateItemEvent): Promise<Item> {
    const id = crypto.randomUUID();
    const item: Item = { id, name: event.name, createdAt: new Date().toISOString() };
    this.store.set(id, item);
    metrics.addMetric("itemCreated", MetricUnit.Count, 1, {
      route: "/items",
      method: "POST",
    });
    return item;
  }

  async getById(id: string): Promise<Item | undefined> {
    return this.store.get(id);
  }
}

const service = new ItemService();

const createItemIdempotent = makeIdempotent((event: CreateItemEvent) => service.create(event), {
  get persistenceLayer() {
    if (!persistenceLayer) throw new Error("Idempotency persistence layer not initialised");
    return persistenceLayer;
  },
  config: idempotencyConfig,
});

/** Manual routing. Each branch sets the route template and its outcome on `log`. */
async function route(request: Request, method: string, path: string, env: Env, log: Logger): Promise<Response> {
  if (method === "GET" && path === "/items") {
    log.setRoute("/items");
    const items = await service.list();
    log.set({ items: { count: items.length } });
    return Response.json(items);
  }

  if (method === "POST" && path === "/items") {
    log.setRoute("/items");
    const body = (await request.json()) as { name?: string };
    if (!body.name) {
      log.warn("Item not created: missing name");
      return new Response("Missing required field: name", { status: 400 });
    }
    persistenceLayer ??= new KVPersistenceLayer({ binding: env.IDEMPOTENCY_KV });
    const idempotencyKey = request.headers.get("Idempotency-Key") ?? body.name;
    let item: Item;
    try {
      item = await createItemIdempotent({ idempotencyKey, name: body.name });
    } catch (error) {
      // A duplicate of a request still running: the client should retry later with the same key.
      if (error instanceof IdempotencyConflictError) {
        log.warn("Item not created: a request with this key is in progress");
        return new Response("A request with this Idempotency-Key is already being processed", { status: 409 });
      }
      // Only with payloadValidationEnabled: the key was used for a different item.
      if (error instanceof IdempotencyPayloadMismatchError) {
        log.warn("Item not created: key reused with a different payload");
        return new Response("This Idempotency-Key was already used with a different request", { status: 422 });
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

    // One logger per request. Nothing is shared between requests.
    const log = createLogger({ request, env, ctx });
    metrics.setBackend(new PipelinesBackend({ binding: env.METRICS_PIPELINE }));

    let response: Response | undefined;
    try {
      response = await route(request, method, path, env, log);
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
