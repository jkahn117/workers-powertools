/**
 * KV-backed persistence layer for idempotency records.
 *
 * @example
 * ```ts
 * import { KVPersistenceLayer } from "@workers-powertools/idempotency/kv";
 *
 * const persistence = new KVPersistenceLayer({ binding: env.IDEMPOTENCY_KV });
 * ```
 */

import { IdempotencyConflictError } from "./errors";
import type { PersistenceLayer, IdempotencyRecord } from "./persistence";
import { malformedRecordError, parseRecord } from "./record";

/** KV rejects an `expirationTtl` below 60 seconds. */
const MIN_TTL_SECONDS = 60;

/**
 * KV allows one write per key per second and rejects more with a 429. A claim followed by a fast
 * function's result is two writes to one key, so a rate-limited write is retried after a second.
 */
async function retryRateLimited(write: () => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await write();
    } catch (error) {
      if (attempt === 3 || !String(error).includes("429")) {
        throw error;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 1000);
      });
    }
  }
}

/**
 * KV-backed persistence layer for idempotency records.
 *
 * **Consistency limit:** KV has no conditional write, and a write can take 60 seconds or more to
 * be visible in other Cloudflare locations. `putRecord` checks for a live record before writing,
 * but two concurrent first calls, or a retry served by another location within that window, can
 * both run the function. Use the D1 layer when that must not happen.
 */
export class KVPersistenceLayer implements PersistenceLayer {
  private readonly binding: KVNamespace;
  private readonly keyPrefix: string;

  constructor(options: { binding: KVNamespace; keyPrefix?: string }) {
    this.binding = options.binding;
    this.keyPrefix = options.keyPrefix ?? "idempotency";
  }

  private buildKey(idempotencyKey: string): string {
    return `${this.keyPrefix}:${idempotencyKey}`;
  }

  async getRecord(idempotencyKey: string): Promise<IdempotencyRecord | undefined> {
    const raw = await this.binding.get(this.buildKey(idempotencyKey));
    if (raw === null) {
      return undefined;
    }

    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw malformedRecordError(idempotencyKey);
    }
    // An expired record is left for the KV TTL to remove: deleting it here could remove a newer
    // claim written by another request since this read.
    return parseRecord(value, idempotencyKey, Date.now());
  }

  async putRecord(record: IdempotencyRecord): Promise<void> {
    // Best effort only: another request can write between this read and the write below.
    if (await this.getRecord(record.idempotencyKey)) {
      throw new IdempotencyConflictError(record.idempotencyKey);
    }
    await this.write(record);
  }

  async updateRecord(record: IdempotencyRecord, claimExpiresAt: number): Promise<boolean> {
    if (!(await this.holdsClaim(record.idempotencyKey, claimExpiresAt))) {
      return false;
    }
    await this.write(record);
    return true;
  }

  async deleteRecord(idempotencyKey: string, claimExpiresAt: number): Promise<boolean> {
    if (!(await this.holdsClaim(idempotencyKey, claimExpiresAt))) {
      return false;
    }
    await retryRateLimited(() => this.binding.delete(this.buildKey(idempotencyKey)));
    return true;
  }

  /**
   * Best effort: reads the record and compares it with the claim, but another request can write
   * between this read and the caller's write, and the read can be stale. A missing record counts
   * as held, since nothing visible has replaced the claim.
   */
  private async holdsClaim(idempotencyKey: string, claimExpiresAt: number): Promise<boolean> {
    const raw = await this.binding.get(this.buildKey(idempotencyKey));
    if (raw === null) {
      return true;
    }
    try {
      const stored: unknown = JSON.parse(raw);
      return (
        typeof stored === "object" &&
        stored !== null &&
        "status" in stored &&
        stored.status === "IN_PROGRESS" &&
        "expiresAt" in stored &&
        stored.expiresAt === claimExpiresAt
      );
    } catch {
      return false;
    }
  }

  private write(record: IdempotencyRecord): Promise<void> {
    // The KV TTL only clears storage; `expiresAt` decides when the record stops counting.
    const expirationTtl = Math.max(MIN_TTL_SECONDS, Math.ceil((record.expiresAt - Date.now()) / 1000));
    return retryRateLimited(() =>
      this.binding.put(this.buildKey(record.idempotencyKey), JSON.stringify(record), { expirationTtl }),
    );
  }
}
