/**
 * One wide event per request with no library: the event is an object created
 * inside fetch, filled in while the request runs, and written once.
 */
import { tracing } from "cloudflare:workers";

type Level = "info" | "warn" | "error";
type WideEvent = Record<string, unknown> & { level: Level; message?: string };

const SEVERITY = { info: 0, warn: 1, error: 2 } as const;

/** Records an outcome. The most severe level wins; a milder call leaves it as it is. */
function outcome(event: WideEvent, level: Level, message: string): void {
  if (SEVERITY[level] >= SEVERITY[event.level]) {
    event.level = level;
    event.message = message;
  }
}

function describe(error: unknown): Record<string, unknown> {
  return error instanceof Error
    ? { name: error.name, message: error.message, stack: error.stack }
    : { name: "Error", message: String(error) };
}

/** Writes the event as one JSON line at its level, catching its own failures. */
function emit(event: WideEvent): void {
  let line: string;
  try {
    line = JSON.stringify(event);
  } catch (error) {
    // A BigInt or a cycle: keep the correlation fields and say what failed.
    line = JSON.stringify({ level: event.level, requestId: event.requestId, logError: String(error) });
  }
  if (event.level === "error") {
    console.error(line);
  } else if (event.level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    const startedAt = Date.now();
    const url = new URL(request.url);
    // Created per request. A module-scope object would be shared by every
    // request this isolate is serving at the same time.
    const event: WideEvent = {
      level: "info",
      service: "orders-api",
      requestId: request.headers.get("x-request-id") ?? request.headers.get("cf-ray") ?? crypto.randomUUID(),
      traceId: tracing.getActiveSpan()?.spanContext().traceId,
      method: request.method,
      path: url.pathname,
    };
    let status = 500;
    try {
      const response = await getOrder(url, env, event);
      status = response.status;
      return response;
    } catch (error) {
      // The cause is unknown here, so record the error without guessing a why or fix.
      outcome(event, "error", "Unhandled error");
      event.error = describe(error);
      return new Response("Internal Error", { status: 500 });
    } finally {
      event.status = status;
      event.durationMs = Date.now() - startedAt;
      emit(event);
    }
  },
} satisfies ExportedHandler<Env>;

async function getOrder(url: URL, env: Env, event: WideEvent): Promise<Response> {
  const match = /^\/orders\/([^/]+)$/.exec(url.pathname);
  if (!match?.[1]) {
    return new Response("Not Found", { status: 404 });
  }
  // The route template, so every order lookup groups together.
  event.route = "/orders/:id";
  const id = match[1];
  event.order = { id };

  let order: { total: number } | null;
  try {
    order = await env.ORDERS.get<{ total: number }>(`orders/${id}`, "json");
  } catch (error) {
    // The cause is known here, so the record says why and what to do.
    outcome(event, "error", "Order unreadable");
    event.error = {
      ...describe(error),
      why: `The record orders/${id} in the ORDERS namespace is not valid JSON`,
      fix: "Rewrite the record from the orders database, then find the writer that stored it",
    };
    return new Response("Order unreadable", { status: 500 });
  }
  if (order === null) {
    outcome(event, "warn", "Order not found");
    return new Response("Not Found", { status: 404 });
  }
  event.order = { id, total: order.total };
  return Response.json(order);
}
