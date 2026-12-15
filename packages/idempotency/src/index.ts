/**
 * @workers-powertools/idempotency
 *
 * Run a function once per idempotency key, with pluggable persistence,
 * for Cloudflare Workers. Prevents duplicate processing of webhooks,
 * queue messages, and other at-least-once events.
 */

export { makeIdempotent } from "./makeIdempotent";
export {
  IdempotencyConflictError,
  IdempotencyInvalidEventError,
  IdempotencyMalformedRecordError,
  IdempotencyPayloadMismatchError,
  IdempotencyResultNotStoredError,
} from "./errors";
export { IdempotencyConfig } from "./config";
export type { PersistenceLayer, IdempotencyRecord, IdempotencyStatus } from "./persistence";
