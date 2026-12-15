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

/**
 * Thrown when a live stored record cannot be read. The key stays blocked until the record expires
 * or, if its expiry cannot be read either, until it is deleted, because an unreadable record may
 * stand for work that already ran. A storage outage throws the store's own error instead.
 */
export class IdempotencyMalformedRecordError extends Error {
  constructor(idempotencyKey: string, options?: ErrorOptions) {
    super(
      `Idempotency record for key "${idempotencyKey}" is malformed. The key stays blocked until the record expires or is deleted.`,
      options,
    );
    this.name = "IdempotencyMalformedRecordError";
  }
}

/**
 * Thrown before anything is stored or run when the event cannot give a key or a payload hash: the
 * value at `eventKeyPath` is missing, `null` or empty, or the key or event cannot be serialised to
 * JSON (a BigInt or a circular reference). Retrying the same event will not help.
 */
export class IdempotencyInvalidEventError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "IdempotencyInvalidEventError";
  }
}

/**
 * Thrown when an earlier call with this key completed but its result could not be stored, for
 * example because it was too large for the store or could not be serialised. The function does not
 * run again until the record expires, after `expiresAfterSeconds`, so do not treat this as a
 * failure. `summary` is what `resultSummary` returned for the result, if anything was stored.
 */
export class IdempotencyResultNotStoredError extends Error {
  readonly summary: unknown;

  constructor(idempotencyKey: string, summary?: unknown) {
    super(`Idempotency key "${idempotencyKey}" already completed, but its result was not stored.`);
    this.name = "IdempotencyResultNotStoredError";
    this.summary = summary;
  }
}
