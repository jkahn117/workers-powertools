import { createMiddleware } from "hono/factory";
import { createLogger } from "@workers-powertools/logger";
import type {
  CreateLoggerOptions,
  ErrorDetails,
  Logger,
} from "@workers-powertools/logger";
import { executionContextOf, handlerRoutePath, traceRoutes } from "./context";

/**
 * Options for `injectLogger`: the `createLogger` options except `request`,
 * `env` and `ctx`, which come from the Hono context.
 */
export type InjectLoggerOptions = Omit<CreateLoggerOptions, "request" | "env" | "ctx">;

/** Hono variables set by `injectLogger`. */
export interface LoggerVariables {
  log: Logger;
}

/**
 * Hono middleware that creates one wide-event logger per request, stores it
 * as `c.var.log`, and emits it once after the handler.
 *
 * Before emitting it sets `route` to the template of the route whose
 * handler answered, `status` to the response status, and records `c.error`
 * as an error unless the handler already recorded that same error with
 * `log.error()`. If the handler already called `c.var.log.emit()`, nothing
 * more is written.
 *
 * @example
 * ```ts
 * const app = new Hono<{ Variables: LoggerVariables }>();
 * app.use(injectLogger({ service: "checkout-api" }));
 * app.get("/items/:id", (c) => {
 *   c.var.log.set({ item: { id: c.req.param("id") } });
 *   return c.json({ ok: true });
 * });
 * ```
 */
export function injectLogger(options: InjectLoggerOptions = {}) {
  return createMiddleware<{ Variables: LoggerVariables }>(async (c, next) => {
    const log = createLogger({
      ...options,
      request: c.req.raw,
      env: typeof c.env === "object" && c.env !== null ? c.env : undefined,
      ctx: executionContextOf(c),
    });

    // Remember the error details the handler last recorded, so an error it
    // records and then rethrows is not recorded a second time.
    let recorded: ErrorDetails | undefined;
    const recordError = log.error.bind(log);
    log.error = (message, details) => {
      const { error, why, fix, link } = details ?? {};
      if (error !== undefined || why || fix || link) {
        recorded = { error, why, fix, link };
      }
      recordError(message, details);
    };
    c.set("log", log);

    // Records an error that reached the middleware. The handler's own record
    // wins for the same error (Hono wraps a thrown non-Error, so its cause is
    // compared too). A different error wins but keeps the handler's why, fix
    // and link.
    const recordThrown = (error: unknown): void => {
      const handled = recorded?.error;
      const same =
        handled !== undefined &&
        (error === handled ||
          (!(handled instanceof Error) &&
            typeof error === "object" &&
            error !== null &&
            "cause" in error &&
            error.cause === handled));
      if (!log.emitted && !same) {
        log.error(error instanceof Error ? error.message || error.name : String(error), {
          ...recorded,
          error,
        });
      }
    };

    traceRoutes(c);
    let threw = false;
    try {
      await next();
    } catch (error) {
      // Hono routes handler errors to onError, so this only runs when onError itself throws.
      threw = true;
      recordThrown(error);
      throw error;
    } finally {
      if (!log.emitted) {
        const route = handlerRoutePath(c);
        if (route) {
          log.setRoute(route);
        }
        // After a throw, c.res is Hono's placeholder 200, so status is left out.
        if (!threw) {
          log.set({ status: c.res.status });
          if (c.error) {
            recordThrown(c.error);
          }
        }
        log.emit();
      }
    }
  });
}
