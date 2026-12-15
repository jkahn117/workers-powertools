# Wide events without a library

Read this when writing wide events in a Worker without `@workers-powertools/logger`, when the unit of work is a queue batch, cron run or Durable Object call, or when someone asks why the event cannot live at module scope.

## A complete Worker

A tested Worker that looks up an order. Its tests check one line per request, the warning on a missing order, the error with `why` and `fix` on an unreadable record, and that two overlapping requests keep their own `requestId`.

<!-- source: examples/observability-skill/src/plain-worker.ts -->

```typescript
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
```

## Why the event lives inside the handler

A Worker isolate serves many requests, and while one request awaits I/O another runs. A variable at module scope is shared by all of them. This Worker keeps its request ID at module scope:

<!-- source: examples/observability-skill/src/leaky-worker.ts -->

```typescript
// Wrong: request state at module scope. One isolate serves overlapping
// requests, so while this request awaits, another one overwrites it.
let requestId: string | null = null;

export default {
  async fetch(request): Promise<Response> {
    requestId = request.headers.get("x-request-id");
    const body = await request.text();
    console.log(JSON.stringify({ requestId, bytes: body.length }));
    return new Response("ok");
  },
} satisfies ExportedHandler<Env>;
```

Its test holds request `a` at `await request.text()` while request `b` runs, and both lines then say `"requestId":"b"`. The same failure in a shared logger, where one request's events carried another's request ID and level, is [workers-powertools#5](https://github.com/jkahn117/workers-powertools/issues/5). Cloudflare's [Workers best practices](https://developers.cloudflare.com/workers/best-practices/workers-best-practices/) give the same rule.

## Other units of work

- **Queue batch.** Create the event at the top of `queue()` with `operation` (such as `"sendReceipts"`), and record the queue name, the batch size and the number of messages retried. One event covers the batch; a message's failure goes in its fields.
- **Cron run.** Create the event at the top of `scheduled()` with `operation` and `controller.cron`.
- **Durable Object.** Create the event per method call, fetch or alarm, and pass it down. A Durable Object instance serves many calls, and their awaits interleave, so an event stored on `this` collects fields from several calls ([Rules of Durable Objects](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/)).
