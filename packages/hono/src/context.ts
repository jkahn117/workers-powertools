import type { Context, ExecutionContext } from "hono";
import { matchedRoutes } from "hono/route";

/**
 * Returns the request's ExecutionContext, or undefined when there is none.
 * Hono's `c.executionCtx` getter throws under `app.request()` and in other
 * test harnesses, so it is never read unguarded.
 */
export function executionContextOf(c: Context): ExecutionContext | undefined {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}

/** What `traceRoutes` saw of one request's dispatch. */
interface RouteTrace {
  /** The highest matched-route index that ran. */
  deepest: number;
  /** Indices whose `next()` call has settled. */
  resumed: Set<number>;
}

const traces = new WeakMap<Context, RouteTrace>();

/**
 * Starts recording which matched routes run for this request. Call it from
 * a middleware before `await next()`.
 *
 * Hono's compose sets `c.req.routeIndex = i` before it runs the i-th matched
 * route, and Hono 5 sets it back to i once that route's `next()` settles.
 * Swapping the property for an accessor shows both: the deepest route that
 * ran, and whether that route handed on with `next()` instead of answering.
 * Calls after the first for the same request are no-ops, so `injectLogger`
 * and `injectMetrics` share one trace.
 */
export function traceRoutes(c: Context): void {
  const request = c.req as { routeIndex: unknown };
  const descriptor = Object.getOwnPropertyDescriptor(request, "routeIndex");
  let current: unknown = descriptor?.value;
  // Anything but Hono's plain numeric field means the internals differ:
  // leave it alone, and handlerRoutePath falls back to the last match.
  if (traces.has(c) || typeof current !== "number" || !descriptor?.configurable) {
    return;
  }
  const trace: RouteTrace = { deepest: current, resumed: new Set() };
  try {
    Object.defineProperty(request, "routeIndex", {
      configurable: true,
      enumerable: descriptor.enumerable,
      get: () => current,
      set: (index: number) => {
        // Compose only moves forward to a new route; a lower or equal index
        // is the restore after a route's next() settled.
        if (index > trace.deepest) {
          trace.deepest = index;
        } else {
          trace.resumed.add(index);
        }
        current = index;
      },
    });
    traces.set(c, trace);
  } catch {
    // Not redefinable: handlerRoutePath falls back to the last match.
  }
}

/**
 * The template of the route whose handler produced the response, such as
 * `/items/:id`, or undefined when none did: every route that ran called
 * `next()` and the request fell through to the not-found handler, or a
 * global `app.use()` middleware (template `/*`) answered, which says nothing
 * about the request.
 *
 * Call it after `await next()` in a middleware that called `traceRoutes`.
 * When the trace is missing or did not see Hono 5's restore of the caller's
 * own index (Hono 4 does not restore), it falls back to the last matched
 * route, `routePath(c, -1)`, omitting it when that is an `ALL` wildcard.
 */
export function handlerRoutePath(c: Context): string | undefined {
  const routes = matchedRoutes(c);
  const trace = traces.get(c);
  let route = routes.at(-1);
  if (trace?.resumed.has(c.req.routeIndex)) {
    // The deepest route that ran answered unless it, too, called next().
    route = trace.resumed.has(trace.deepest) ? undefined : routes[trace.deepest];
  } else if (route?.method === "ALL" && route.path.endsWith("*")) {
    route = undefined;
  }
  if (!route?.path || (route.method === "ALL" && route.path === "/*")) {
    return undefined;
  }
  return route.path;
}
