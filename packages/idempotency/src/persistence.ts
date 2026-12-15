/**
 * Status of an idempotency record. `EXPIRED` is never written by this package; a record with that
 * status is read as absent.
 */
export type IdempotencyStatus = "IN_PROGRESS" | "COMPLETED" | "EXPIRED";

/**
 * A stored idempotency record.
 */
export interface IdempotencyRecord {
  /** The idempotency key: a SHA-256 hash of the value at `eventKeyPath`. */
  idempotencyKey: string;

  /** Current status of this execution. */
  status: IdempotencyStatus;

  /**
   * Unix timestamp (ms) at which this record expires. For an IN_PROGRESS record this is the end of
   * its in-progress lifetime; for a COMPLETED record, the end of its result TTL.
   */
  expiresAt: number;

  /** Stored result from the first successful execution, after a JSON round trip. */
  result?: unknown;

  /** SHA-256 hash of the event, set when payload validation is on. */
  payloadHash?: string;
}

/**
 * Abstract interface for idempotency record storage.
 * Implementations are provided for KV, D1, etc.
 */
export interface PersistenceLayer {
  /**
   * Get an existing idempotency record by key.
   * Returns undefined if no record exists or the record has expired
   * (`expiresAt` at or before now). Should throw if a live record is malformed.
   */
  getRecord(idempotencyKey: string): Promise<IdempotencyRecord | undefined>;

  /**
   * Save a new idempotency record with IN_PROGRESS status, replacing an expired one.
   * Should throw `IdempotencyConflictError` if a live record already exists. Only a store
   * that can make this check and the write atomic stops two concurrent first calls from both
   * running.
   */
  putRecord(record: IdempotencyRecord): Promise<void>;

  /**
   * Update an existing record (e.g., to set status to COMPLETED with result).
   */
  updateRecord(record: IdempotencyRecord): Promise<void>;

  /**
   * Delete an idempotency record (e.g., on execution failure).
   */
  deleteRecord(idempotencyKey: string): Promise<void>;
}
