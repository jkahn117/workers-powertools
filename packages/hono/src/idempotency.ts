import { createMiddleware } from "hono/factory";
import { makeIdempotent, IdempotencyConfig, IdempotencyMalformedRecordError } from "@workers-powertools/idempotency";
import type { PersistenceLayer } from "@workers-powertools/idempotency";

/**
 * Options for the idempotency middleware.
 */
export interface InjectIdempotencyOptions {
  /** Persistence layer for storing idempotency records (KV, D1, etc.). */
  persistenceLayer: PersistenceLayer;

  /**
   * Seconds a stored response is replayed.
   * @default 3600
   */
  expiresAfterSeconds?: number;

  /**
   * Seconds a request's claim blocks the key. Set it above the longest time the handler runs.
   * @default 60
   */
  inProgressExpiresAfterSeconds?: number;

  /**
   * Answer 422 when a key is reused with a different method, path, query string or body.
   * @default true
   */
  payloadValidationEnabled?: boolean;

  /**
   * Lifetimes from an `IdempotencyConfig`, as in 0.x. Only `expiresAfterSeconds` and
   * `inProgressExpiresAfterSeconds` are read, and the options above take precedence.
   * @deprecated Pass the lifetimes directly.
   */
  config?: IdempotencyConfig;

  /**
   * Header name that carries the idempotency key.
   * @default "idempotency-key"
   */
  headerName?: string;
}

function toBase64(buffer: ArrayBuffer): string {
  let binary = "";
  for (const byte of new Uint8Array(buffer)) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

/** Thrown for a stored response this middleware cannot rebuild. */
function malformedResponseError(): Error {
  return new Error("Idempotency: the stored response is malformed.");
}

function toHeaders(entries: Array<unknown>): Headers {
  const headers = new Headers();
  for (const entry of entries) {
    if (!Array.isArray(entry)) {
      throw malformedResponseError();
    }
    const pair: Array<unknown> = entry;
    const [name, value] = pair;
    if (typeof name !== "string" || typeof value !== "string") {
      throw malformedResponseError();
    }
    headers.append(name, value);
  }
  return headers;
}

/** Rebuild a stored response. Responses stored by 0.x had a text body and only a content type. */
function toResponse(stored: unknown): Response {
  if (typeof stored !== "object" || stored === null || !("status" in stored) || typeof stored.status !== "number") {
    throw malformedResponseError();
  }
  const { status } = stored;
  const noBody = status === 204 || status === 205 || status === 304;

  if ("body64" in stored && typeof stored.body64 === "string" && "headers" in stored && Array.isArray(stored.headers)) {
    const body = noBody ? null : Uint8Array.from(atob(stored.body64), (char) => char.charCodeAt(0));
    return new Response(body, { status, headers: toHeaders(stored.headers) });
  }
  if (
    "body" in stored &&
    typeof stored.body === "string" &&
    "contentType" in stored &&
    typeof stored.contentType === "string"
  ) {
    return new Response(noBody ? null : stored.body, { status, headers: { "content-type": stored.contentType } });
  }
  throw malformedResponseError();
}

/**
 * The Location header kept with a response that was too large to store, read leniently: a summary
 * in any other shape, including one a later version writes, gives none.
 */
function storedLocation(error: unknown): Record<string, string> | undefined {
  const summary: unknown = error instanceof Error && "summary" in error ? error.summary : undefined;
  if (typeof summary === "object" && summary !== null && "headers" in summary && Array.isArray(summary.headers)) {
    const entries: Array<unknown> = summary.headers;
    for (const entry of entries) {
      if (Array.isArray(entry) && entry[0] === "location" && typeof entry[1] === "string") {
        return { location: entry[1] };
      }
    }
  }
  return undefined;
}

/** What the middleware stores for a response it will replay. */
interface StoredResponse {
  status: number;
  headers: Array<[string, string]>;
  /** The body, base64-encoded so binary bodies replay byte for byte. */
  body64: string;
}

/**
 * Hono middleware that runs the downstream handler once per idempotency key.
 *
 * A response with a status below 400 is stored and replayed for later requests with the same key.
 * A response of 400 or above, or a thrown error, is not stored, so a retry runs the handler again.
 * A duplicate that arrives while the first request is running gets 409; a key reused with a
 * different method, path, query or body gets 422 when payload validation is on (the default); a
 * stored record that cannot be read gets 500 without running the handler. A response that cannot be
 * stored is returned once; later requests get 409 with the code `idempotency_response_not_stored`
 * and its Location header, and the handler does not run again until `expiresAfterSeconds` has
 * passed. Each of these answers is JSON with an `error` message and a stable `code`.
 *
 * @param options - Persistence layer, lifetimes, payload validation and optional header name.
 */
export function injectIdempotency(options: InjectIdempotencyOptions) {
  const { headerName = "idempotency-key" } = options;
  const config = new IdempotencyConfig({
    eventKeyPath: "key",
    expiresAfterSeconds: options.expiresAfterSeconds ?? options.config?.expiresAfterSeconds,
    inProgressExpiresAfterSeconds:
      options.inProgressExpiresAfterSeconds ?? options.config?.inProgressExpiresAfterSeconds,
    payloadValidationEnabled: options.payloadValidationEnabled ?? true,
  });

  return createMiddleware(async (c, next) => {
    const idempotencyKey = c.req.header(headerName);

    // Without a key the request runs unprotected, as it would without this middleware.
    if (!idempotencyKey) {
      await next();
      return;
    }

    // Thrown out of the wrapped handler so makeIdempotent releases the key instead of storing a failure.
    const notStored = new Error("Idempotency: response not stored");
    let handlerRan = false;

    const idempotentHandler = makeIdempotent(
      async (_event: unknown): Promise<StoredResponse> => {
        handlerRan = true;
        await next();

        const response = c.res;
        if (c.error || response.status >= 400) {
          throw notStored;
        }
        return {
          status: response.status,
          headers: [...response.headers].filter(([name]) => name !== "set-cookie"),
          body64: toBase64(await response.clone().arrayBuffer()),
        };
      },
      {
        get persistenceLayer() {
          return options.persistenceLayer;
        },
        config,
        // Stored in place of a response too large to store: everything but the body.
        resultSummary: ({ status, headers }) => ({ status, headers }),
      },
    );

    // The payload fingerprint covers what makes two requests the same operation. The body is read
    // from a clone, so c.req.raw stays readable; if something already read the body, from Hono's cache.
    const url = new URL(c.req.url);
    const readBody = () => (c.req.raw.bodyUsed ? c.req.arrayBuffer() : c.req.raw.clone().arrayBuffer());
    const event = config.payloadValidationEnabled
      ? {
          key: idempotencyKey,
          request: [
            c.req.method,
            url.pathname + url.search,
            toBase64(await crypto.subtle.digest("SHA-256", await readBody())),
          ],
        }
      : { key: idempotencyKey };

    try {
      const stored = await idempotentHandler(event);
      if (!handlerRan) {
        try {
          c.res = toResponse(stored);
        } catch (error) {
          // Includes a body that is not base64 or a status Response rejects.
          throw new IdempotencyMalformedRecordError(idempotencyKey, { cause: error });
        }
      }
    } catch (error) {
      if (error === notStored) {
        return;
      }
      const name = error instanceof Error ? error.name : "";
      // `code` is part of the API: clients branch on it, not on the message.
      const answer = (status: 409 | 422 | 500, code: string, message: string, headers?: Record<string, string>) => {
        c.res = c.json({ error: message, code }, status, headers);
      };
      if (name === "IdempotencyConflictError") {
        return answer(409, "idempotency_in_progress", "A request with this idempotency key is already being processed");
      }
      if (name === "IdempotencyResultNotStoredError") {
        // The handler ran, so this is not a failure. Only Location is replayed: the other headers
        // describe a body this answer does not carry.
        return answer(
          409,
          "idempotency_response_not_stored",
          "A request with this idempotency key already completed, but its response was not stored",
          storedLocation(error),
        );
      }
      if (name === "IdempotencyPayloadMismatchError") {
        return answer(
          422,
          "idempotency_request_mismatch",
          "This idempotency key was already used with a different request",
        );
      }
      if (name === "IdempotencyMalformedRecordError") {
        // The handler may already have run for this key, so it does not run again.
        return answer(
          500,
          "idempotency_record_unreadable",
          "The stored record for this idempotency key cannot be read",
        );
      }
      throw error;
    }
  });
}
