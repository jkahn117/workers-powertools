/**
 * Status of an idempotency record. `COMPLETED_WITHOUT_RESULT` records that the function completed
 * but its result could not be stored; its `result` holds what `resultSummary` returned, if anything.
 * 0.x also listed `EXPIRED`, which no version of this package writes; the bundled layers still read
 * a stored `EXPIRED` record as absent.
 */
export type IdempotencyStatus = "IN_PROGRESS" | "COMPLETED" | "COMPLETED_WITHOUT_RESULT";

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

  /**
   * Stored result from the first successful execution, after a JSON round trip. For a
   * `COMPLETED_WITHOUT_RESULT` record, the summary from `resultSummary` instead.
   */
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
   * Returns undefined if no record exists or the record has expired (`expiresAt` at or before
   * now). Must throw `IdempotencyMalformedRecordError`, not return undefined, for a live record it
   * cannot read: that record may stand for work that already ran.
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
   * Replace this call's claim with its outcome, but only while the stored record is still that
   * claim: `IN_PROGRESS` with `expiresAt` equal to `claimExpiresAt`. Returns `false` and changes
   * nothing when the claim has been replaced, which happens when the call outlived
   * `inProgressExpiresAfterSeconds` and another call took the key.
   *
   * The outcome is the COMPLETED record with the result. When that write throws, it is called again
   * with the same record, unless the error is a `TypeError` (a result JSON cannot hold), and then
   * with a COMPLETED_WITHOUT_RESULT record. A write that took effect before it threw has replaced
   * the claim, so the condition makes these later calls return `false`.
   */
  updateRecord(record: IdempotencyRecord, claimExpiresAt: number): Promise<boolean>;

  /**
   * Delete this call's claim after the function threw, with the same condition as `updateRecord`.
   * Returns `false` and deletes nothing when the claim has been replaced.
   */
  deleteRecord(idempotencyKey: string, claimExpiresAt: number): Promise<boolean>;
}
