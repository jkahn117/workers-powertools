/**
 * Built-in PII patterns used by `createRedactor()` from
 * `@workers-powertools/logger/redact`. Pick a subset to redact fewer kinds.
 *
 * @example
 * ```ts
 * import { BUILTIN_REDACT_PATTERNS, createRedactor } from "@workers-powertools/logger/redact";
 *
 * const redact = createRedactor([BUILTIN_REDACT_PATTERNS.email, BUILTIN_REDACT_PATTERNS.jwt]);
 * ```
 */
export const BUILTIN_REDACT_PATTERNS = {
  card: { regex: /\b(?:\d[ -]*?){13,19}\b/g, replacement: "[REDACTED_CARD]" },
  email: {
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    replacement: "[REDACTED_EMAIL]",
  },
  ipv4: {
    regex: /\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d?\d)\b/g,
    replacement: "[REDACTED_IP]",
  },
  jwt: {
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: "[REDACTED_JWT]",
  },
} as const;
