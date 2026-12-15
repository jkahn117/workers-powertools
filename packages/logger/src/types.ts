/** Severity of a recorded call or of the emitted event. */
export type LogLevel = "debug" | "info" | "warn" | "error";

/** Minimum level written. `silent` writes nothing. Matched case-insensitively. */
export type LogLevelFloor = LogLevel | "silent";

/** Structured fields accepted by `set`, the level methods and `emit`. */
export type Fields = Record<string, unknown>;

/**
 * Details accepted by `log.error()`. `error`, `why`, `fix` and `link` are
 * emitted under the event's `error` object; any other key is merged into
 * the event like `set()`.
 */
export interface ErrorDetails extends Fields {
  /** The thrown value. Normalised to `{ name, message, stack }`. */
  error?: unknown;
  /** Why the failure happened. */
  why?: string;
  /** What the operator or caller can do about it. */
  fix?: string;
  /** Link to a runbook, dashboard or doc. */
  link?: string;
}

/** One level-method call, as it appears in `requestLogs`. */
export interface LogRecord {
  level: LogLevel;
  message: string;
  timestamp: string;
}

/**
 * The part of the Workers `ExecutionContext` the logger reads, useful for
 * building a fake context in tests.
 */
export interface TracingContext {
  tracing?: {
    getActiveSpan?: () => { spanContext?: () => { traceId?: string } | undefined } | undefined;
  };
}

/** Options for `createLogger`. Every field is optional. */
export interface CreateLoggerOptions {
  /** Service name. Falls back to `env.POWERTOOLS_SERVICE_NAME`, then `"service_undefined"`. */
  service?: string;
  /** Incoming request. Supplies `method`, `path`, `requestId` and opted-in `cf` keys. */
  request?: Request;
  /** Worker bindings. Read for `POWERTOOLS_LOG_LEVEL` and `POWERTOOLS_SERVICE_NAME`. */
  env?: object;
  /**
   * Execution context. `traceId` is read from
   * `ctx.tracing.getActiveSpan().spanContext()` when present (see `TracingContext`).
   * Typed as `object` because older `@cloudflare/workers-types` releases
   * declare `tracing` without `getActiveSpan`.
   */
  ctx?: object;
  /** Names a non-HTTP unit of work, such as a queue batch, cron run or Durable Object method. */
  operation?: string;
  /** Overrides the request ID taken from headers. */
  requestId?: string;
  /** Level floor. Overrides `env.POWERTOOLS_LOG_LEVEL`. Defaults to `"info"`. */
  level?: LogLevelFloor | Uppercase<LogLevelFloor>;
  /** Keys of `request.cf` to include under `cf`. None by default. */
  cf?: ReadonlyArray<string>;
  /** Fraction of non-error events to write, 0 to 1. Error events are always written. */
  sampleRate?: number;
  /** Runs on the final event just before it is written. See `@workers-powertools/logger/redact`. */
  redact?: (event: Fields) => void;
}

/** A request-scoped wide-event logger. Create one per unit of work. */
export interface Logger {
  /** Deep-merges plain objects into the event. Arrays and other values replace. */
  set(fields: Fields): void;
  /** Recorded in `requestLogs` only when the floor is `debug`. Never sets the level or message. */
  debug(message: string, fields?: Fields): void;
  /** Records an info call. */
  info(message: string, fields?: Fields): void;
  /** Records a warning. Raises the event level to at least `warn`. */
  warn(message: string, fields?: Fields): void;
  /** Records an error. Raises the event level to `error`. */
  error(message: string, details?: ErrorDetails): void;
  /** Sets the matched route template, such as `/items/:id`. */
  setRoute(route: string): void;
  /** Merges `extra`, adds `durationMs` and writes the event. Later calls are no-ops. */
  emit(extra?: Fields): void;
  /** Whether `emit()` has run. */
  readonly emitted: boolean;
  /**
   * The request ID worked out when the logger was created: the `requestId`
   * option, `x-request-id`, `cf-ray`, or a generated UUID. Pass it to other
   * per-request tools, such as `createMetrics`, so their records join on
   * one ID. `set({ requestId })` changes the emitted field, not this value.
   */
  readonly requestId: string;
}
