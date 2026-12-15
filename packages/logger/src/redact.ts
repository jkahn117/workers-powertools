/**
 * @workers-powertools/logger/redact
 *
 * PII redaction for wide events. A separate entry point so the patterns are
 * only bundled when imported.
 *
 * @example
 * ```ts
 * import { createLogger } from "@workers-powertools/logger";
 * import { createRedactor } from "@workers-powertools/logger/redact";
 *
 * const log = createLogger({ request, env, redact: createRedactor() });
 * ```
 */

import type { Fields } from "./types";
import { BUILTIN_REDACT_PATTERNS } from "./redactPatterns";

export { BUILTIN_REDACT_PATTERNS };

/** A pattern to replace. Use a global (`g`) regex so every match is replaced. */
export interface RedactPattern {
  regex: RegExp;
  replacement: string;
}

// Identifiers the logger writes for correlation. Redacting them would break
// the join to traces and other logs, and digit-heavy IDs can look like cards.
const SKIPPED_KEYS = new Set(["timestamp", "requestId", "traceId"]);

function redactString(value: string, patterns: ReadonlyArray<RedactPattern>): string {
  for (const { regex, replacement } of patterns) {
    regex.lastIndex = 0;
    value = value.replace(regex, replacement);
  }
  return value;
}

/**
 * Returns a redacted copy of `value`. Copies instead of mutating so caller
 * objects referenced by the event are left untouched.
 * Walks arbitrary event values, so it takes and returns `unknown`.
 */
// oxlint-disable-next-line quality/no-unknown-returns
function redactValue(value: unknown, patterns: ReadonlyArray<RedactPattern>): unknown {
  if (typeof value === "string") {
    return redactString(value, patterns);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  // Any non-null object is read by key, as JSON.stringify reads it.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const record = value as Fields;
  // Follow JSON.stringify: serialise Date and similar through toJSON first.
  const json = record["toJSON"];
  if (typeof json === "function") {
    return redactValue(json.call(value), patterns);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, patterns));
  }
  const copy: Fields = {};
  for (const key of Object.keys(value)) {
    // Define rather than assign, so an own "__proto__" key (merge keeps one
    // inside arrays) stays a key instead of swapping the copy's prototype.
    Object.defineProperty(copy, key, {
      value: redactValue(record[key], patterns),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

/**
 * Creates a `redact` function for `createLogger`. It replaces matches of
 * `patterns` in every string of the final event, at any depth, except the
 * correlation fields `timestamp`, `requestId` and `traceId`.
 *
 * @param patterns - Defaults to every pattern in `BUILTIN_REDACT_PATTERNS`.
 */
export function createRedactor(
  patterns: ReadonlyArray<RedactPattern> = Object.values(BUILTIN_REDACT_PATTERNS),
): (event: Fields) => void {
  return (event) => {
    for (const key of Object.keys(event)) {
      if (!SKIPPED_KEYS.has(key)) {
        event[key] = redactValue(event[key], patterns);
      }
    }
  };
}
