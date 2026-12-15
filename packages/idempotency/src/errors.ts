/**
 * Thrown when a record for the key is still `IN_PROGRESS`: another invocation is running it, or
 * died less than `inProgressExpiresAfterSeconds` ago.
 */
export class IdempotencyConflictError extends Error {
  constructor(idempotencyKey: string) {
    super(`Idempotency conflict: key "${idempotencyKey}" is already being processed.`);
    this.name = "IdempotencyConflictError";
  }
}

/**
 * Thrown when a key is reused with a payload whose hash differs from the one stored with the
 * first call. Only raised when `payloadValidationEnabled` is on and the stored record has a hash.
 */
export class IdempotencyPayloadMismatchError extends Error {
  constructor(idempotencyKey: string) {
    super(`Idempotency key "${idempotencyKey}" was already used with a different payload.`);
    this.name = "IdempotencyPayloadMismatchError";
  }
}
