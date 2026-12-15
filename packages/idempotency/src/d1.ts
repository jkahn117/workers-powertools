/**
 * D1-backed persistence layer for idempotency records.
 *
 * @example
 * ```ts
 * import { D1PersistenceLayer } from "@workers-powertools/idempotency/d1";
 *
 * const persistence = new D1PersistenceLayer({ binding: env.DB });
 * await persistence.initialize(); // creates table if not exists
 * ```
 */

import { IdempotencyConflictError } from "./errors";
import type { PersistenceLayer, IdempotencyRecord } from "./persistence";
import { malformedRecordError, parseRecord } from "./record";

/** Matches the row only while it is still the claim this call made, identified by its expiry. */
const CLAIM_HELD = "idempotency_key = ? AND status = 'IN_PROGRESS' AND expires_at = ?";

function toJson(value: unknown): string | null {
  return value === undefined ? null : JSON.stringify(value);
}

/**
 * D1-backed persistence layer. `putRecord` claims a key with one conditional statement, so two
 * concurrent first calls cannot both succeed.
 */
export class D1PersistenceLayer implements PersistenceLayer {
  private readonly binding: D1Database;
  private readonly tableName: string;

  constructor(options: { binding: D1Database; tableName?: string }) {
    this.binding = options.binding;
    this.tableName = options.tableName ?? "idempotency_records";
    // The table name is interpolated into SQL.
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(this.tableName)) {
      throw new TypeError(`D1PersistenceLayer: tableName "${this.tableName}" must be a plain SQL identifier.`);
    }
  }

  /**
   * Create the idempotency table if it doesn't exist.
   * Call once during setup or on first use.
   */
  async initialize(): Promise<void> {
    await this.binding
      .prepare(
        `CREATE TABLE IF NOT EXISTS ${this.tableName} (
          idempotency_key TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          result TEXT,
          payload_hash TEXT
        )`,
      )
      .run();
  }

  async getRecord(idempotencyKey: string): Promise<IdempotencyRecord | undefined> {
    const row = await this.binding
      .prepare(
        `SELECT idempotency_key, status, expires_at, result, payload_hash FROM ${this.tableName} WHERE idempotency_key = ?`,
      )
      .bind(idempotencyKey)
      .first();

    if (!row) {
      return undefined;
    }

    // An expired row is left in place: `putRecord` overwrites it, and deleting it here could
    // remove a newer claim written by another request since this read.
    const record = parseRecord(
      {
        idempotencyKey: row["idempotency_key"],
        status: row["status"],
        expiresAt: row["expires_at"],
        payloadHash: row["payload_hash"],
      },
      idempotencyKey,
      Date.now(),
    );

    const result = row["result"];
    if (record && result !== null) {
      if (typeof result !== "string") {
        throw malformedRecordError(idempotencyKey);
      }
      try {
        record.result = JSON.parse(result);
      } catch {
        throw malformedRecordError(idempotencyKey);
      }
    }

    return record;
  }

  async putRecord(record: IdempotencyRecord): Promise<void> {
    // Insert, or take over a row that has expired, in one statement. D1 runs each statement
    // atomically, so when a live row exists nothing changes and the claim fails. A row with status
    // EXPIRED counts as expired: 0.x's status type allowed it, though this package never wrote it.
    const { meta } = await this.binding
      .prepare(
        `INSERT INTO ${this.tableName} (idempotency_key, status, expires_at, result, payload_hash)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (idempotency_key) DO UPDATE SET
           status = excluded.status, expires_at = excluded.expires_at,
           result = excluded.result, payload_hash = excluded.payload_hash
         WHERE ${this.tableName}.expires_at <= ? OR ${this.tableName}.status = 'EXPIRED'`,
      )
      .bind(
        record.idempotencyKey,
        record.status,
        record.expiresAt,
        toJson(record.result),
        record.payloadHash ?? null,
        Date.now(),
      )
      .run();

    if (meta.changes === 0) {
      throw new IdempotencyConflictError(record.idempotencyKey);
    }
  }

  async updateRecord(record: IdempotencyRecord, claimExpiresAt: number): Promise<boolean> {
    const { meta } = await this.binding
      .prepare(
        `UPDATE ${this.tableName}
         SET status = ?, expires_at = ?, result = ?, payload_hash = ?
         WHERE ${CLAIM_HELD}`,
      )
      .bind(
        record.status,
        record.expiresAt,
        toJson(record.result),
        record.payloadHash ?? null,
        record.idempotencyKey,
        claimExpiresAt,
      )
      .run();
    return meta.changes > 0;
  }

  async deleteRecord(idempotencyKey: string, claimExpiresAt: number): Promise<boolean> {
    const { meta } = await this.binding
      .prepare(`DELETE FROM ${this.tableName} WHERE ${CLAIM_HELD}`)
      .bind(idempotencyKey, claimExpiresAt)
      .run();
    return meta.changes > 0;
  }
}
