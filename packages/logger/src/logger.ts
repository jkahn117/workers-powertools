import type {
  CreateLoggerOptions,
  ErrorDetails,
  Fields,
  Logger,
  LogLevel,
  LogLevelFloor,
  LogRecord,
  TracingContext,
} from "./types";

const SEVERITY: Record<LogLevelFloor, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

// Top-level fields in output order. Any other field follows them.
const RESERVED = [
  "level",
  "message",
  "timestamp",
  "service",
  "requestId",
  "traceId",
  "operation",
  "method",
  "path",
  "route",
  "status",
  "durationMs",
  "cf",
  "error",
  "requestLogs",
];

const CONSOLE_METHOD = {
  debug: "log",
  info: "log",
  warn: "warn",
  error: "error",
} as const;

function isPlainObject(value: unknown): value is Fields {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Deep-merges plain objects; arrays and other values replace. Plain objects
 * are copied into fresh objects, so later caller mutations to them do not
 * leak into the event. Arrays and other values are kept by reference.
 * A plain object nested inside itself is cut at the repeat with "[Circular]".
 */
function merge(target: Fields, source: Fields, parents: Array<unknown> = []): void {
  parents.push(source);
  for (const key of Object.keys(source)) {
    // A parsed payload can carry "__proto__"; assigning it would swap the prototype.
    if (key === "__proto__") {
      continue;
    }
    const value = source[key];
    if (parents.includes(value)) {
      target[key] = "[Circular]";
    } else if (isPlainObject(value)) {
      const current = target[key];
      const next = isPlainObject(current) ? current : {};
      merge(next, value, parents);
      target[key] = next;
    } else {
      target[key] = value;
    }
  }
  parents.pop();
}

// The reserved fields and `logError` whose values are strings, numbers or
// booleans. JSON.stringify cannot throw on the result.
function scalars(source: Fields): Fields {
  const picked: Fields = {};
  for (const key of [...RESERVED, "logError"]) {
    if (["string", "number", "boolean"].includes(typeof source[key])) {
      picked[key] = source[key];
    }
  }
  return picked;
}

function isFloor(level: string): level is LogLevelFloor {
  return Object.hasOwn(SEVERITY, level);
}

function parseFloor(value: unknown): LogLevelFloor | undefined {
  const level = typeof value === "string" ? value.toLowerCase() : "";
  return isFloor(level) ? level : undefined;
}

function readTraceId(ctx: TracingContext | undefined): string | undefined {
  // ctx.tracing is new and absent in tests and older runtimes; never let it break logging.
  try {
    const traceId = ctx?.tracing?.getActiveSpan?.()?.spanContext?.()?.traceId;
    // An all-zero ID marks an untraced request.
    return traceId && /[^0]/.test(traceId) ? traceId : undefined;
  } catch {
    return undefined;
  }
}

function pickCf(
  request: Request | undefined,
  keys: ReadonlyArray<string> | undefined,
): Fields | undefined {
  const source = (request as { cf?: Fields } | undefined)?.cf;
  if (!source || !keys) {
    return undefined;
  }
  const picked: Fields = {};
  for (const key of keys) {
    if (source[key] !== undefined) {
      picked[key] = source[key];
    }
  }
  return Object.keys(picked).length > 0 ? picked : undefined;
}

function normaliseError(error: unknown): Fields {
  if (error instanceof Error) {
    return { name: error.name, message: error.message, stack: error.stack };
  }
  return error === undefined ? {} : { name: "Error", message: String(error) };
}

/**
 * Creates a request-scoped wide-event logger. Level methods record calls;
 * nothing is written until `emit()`, which writes one JSON line.
 *
 * Holds no module-scope state, so concurrent requests in one isolate
 * cannot see each other's fields.
 */
export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const { request, sampleRate = 1 } = options;
  // `env` is typed `object` in the public options; only two string keys are read from it.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const env = (options.env ?? {}) as Fields;
  const startedAt = Date.now();
  const floor =
    SEVERITY[
      parseFloor(options.level) ?? parseFloor(env["POWERTOOLS_LOG_LEVEL"]) ?? "info"
    ];
  const envService = env["POWERTOOLS_SERVICE_NAME"];
  const headers = request?.headers;
  const method = request?.method;
  const path = request ? new URL(request.url).pathname : undefined;

  // Values derived from the inputs. Fields set by the caller override them.
  const context: Fields = {
    service:
      options.service ||
      (typeof envService === "string" && envService) ||
      "service_undefined",
    requestId:
      options.requestId ||
      headers?.get("x-request-id") ||
      headers?.get("cf-ray") ||
      crypto.randomUUID(),
    traceId: readTraceId(options.ctx),
    operation: options.operation,
    method,
    path,
    cf: pickCf(request, options.cf),
  };

  const fields: Fields = {};
  const records: Array<LogRecord> = [];
  let level: LogLevel = "info";
  let message: string | undefined;
  let emitted = false;
  let warned = false;

  // Returns true once emitted, warning on the first ignored call only.
  function sealed(): boolean {
    if (emitted && !warned) {
      warned = true;
      console.warn("[workers-powertools/logger] Event already emitted; call ignored.");
    }
    return emitted;
  }

  function record(recordLevel: LogLevel, text: string, extra?: Fields): boolean {
    if (sealed() || (recordLevel === "debug" && floor > SEVERITY["debug"])) {
      return false;
    }
    records.push({
      level: recordLevel,
      message: text,
      timestamp: new Date().toISOString(),
    });
    // Debug never decides the outcome; otherwise the most severe, most recent call wins.
    if (recordLevel !== "debug" && SEVERITY[recordLevel] >= SEVERITY[level]) {
      level = recordLevel;
      message = text;
    }
    if (extra) {
      merge(fields, extra);
    }
    return true;
  }

  return {
    get emitted() {
      return emitted;
    },

    set(extra) {
      if (!sealed()) {
        merge(fields, extra);
      }
    },

    debug(text, extra) {
      record("debug", text, extra);
    },

    info(text, extra) {
      record("info", text, extra);
    },

    warn(text, extra) {
      record("warn", text, extra);
    },

    error(text, details?: ErrorDetails) {
      const { error, why, fix, link, ...rest } = details ?? {};
      if (record("error", text, rest) && (error !== undefined || why || fix || link)) {
        fields["error"] = { ...normaliseError(error), why, fix, link };
      }
    },

    setRoute(route) {
      if (!sealed()) {
        fields["route"] = route;
      }
    },

    emit(extra) {
      if (sealed()) {
        return;
      }
      emitted = true;
      // Sampling is decided here so an error recorded late in the request is never dropped.
      if (
        SEVERITY[level] < floor ||
        (level !== "error" && sampleRate < 1 && Math.random() >= sampleRate)
      ) {
        return;
      }

      // Builds the event from the logger's own data, so it cannot throw.
      const build = (): Fields => {
        const route = fields["route"];
        const computed: Fields = {
          level,
          message:
            message ??
            (method
              ? `${method} ${typeof route === "string" ? route : path}`
              : (context["operation"] ?? "event")),
          timestamp: new Date(startedAt).toISOString(),
          durationMs: Date.now() - startedAt,
          requestLogs: records.length > 1 ? records : undefined,
        };
        const event: Fields = {};
        for (const key of RESERVED) {
          const value = key in computed ? computed[key] : (fields[key] ?? context[key]);
          if (value !== undefined) {
            event[key] = value;
          }
        }
        for (const key of Object.keys(fields)) {
          if (!RESERVED.includes(key)) {
            event[key] = fields[key];
          }
        }
        return event;
      };

      // Logging must never change a request's outcome, so nothing below may
      // throw. If merging, redaction or serialisation fails (a throwing getter,
      // a BigInt, a cycle), write the scalar reserved fields plus `logError`
      // naming the step that failed.
      let step = "merge";
      let line: string;
      try {
        if (extra) {
          merge(fields, extra);
        }
        const event = build();
        step = "redact";
        options.redact?.(event);
        step = "serialise";
        line = JSON.stringify(event);
      } catch (error) {
        const fallback = scalars(build());
        // A thrown value can be anything; `.message` is read only when it is there.
        fallback["logError"] =
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion
          `${step} failed: ${(error as Error)?.message ?? "unknown error"}`;
        try {
          options.redact?.(fallback);
        } catch {
          // Redaction failed again: never write unredacted user text.
          fallback["message"] = fallback["path"] = fallback["route"] = undefined;
        }
        // Filtered again in case redact put a value JSON.stringify rejects.
        line = JSON.stringify(scalars(fallback));
      }
      console[CONSOLE_METHOD[level]](line);
    },
  };
}
