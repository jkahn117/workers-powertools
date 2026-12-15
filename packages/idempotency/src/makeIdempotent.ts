import type { IdempotencyConfig } from "./config";
import { IdempotencyConflictError, IdempotencyPayloadMismatchError } from "./errors";
import type { PersistenceLayer } from "./persistence";
import { canonicalJson, extractKeyFromEvent, hashPayload } from "./utils";

export { IdempotencyConflictError, IdempotencyPayloadMismatchError };

/**
 * Wrap an async function to prevent duplicate execution.
 *
 * On first invocation for a given key, executes the function and stores
 * the result. On subsequent invocations within the TTL, returns the
 * stored result without re-executing.
 */
export function makeIdempotent<TEvent, TResult>(
  fn: (event: TEvent) => Promise<TResult>,
  options: {
    persistenceLayer: PersistenceLayer;
    config: IdempotencyConfig;
  },
): (event: TEvent) => Promise<TResult> {
  // Do NOT destructure options here — persistenceLayer may be a getter
  // that is only valid after the first request (lazy initialisation pattern).
  // Access options.persistenceLayer inside the returned function instead.

  return async (event: TEvent): Promise<TResult> => {
    const { persistenceLayer, config } = options;
    const idempotencyKey = await hashPayload(extractKeyFromEvent(event, config.eventKeyPath));
    const payloadHash = config.payloadValidationEnabled ? await hashPayload(canonicalJson(event)) : undefined;

    const existing = await persistenceLayer.getRecord(idempotencyKey);

    if (existing && existing.expiresAt > Date.now()) {
      // A claim is a conflict whatever its hash: 0.x claims carry a hash computed without sorted
      // keys, which could differ for the same payload.
      if (existing.status === "IN_PROGRESS") {
        throw new IdempotencyConflictError(idempotencyKey);
      }

      // Records without a hash were written with validation off, or before 1.0: nothing to compare.
      if (payloadHash && existing.payloadHash && existing.payloadHash !== payloadHash) {
        throw new IdempotencyPayloadMismatchError(idempotencyKey);
      }

      if (existing.status === "COMPLETED") {
        // The stored result is the earlier return value of this function after a JSON round trip;
        // TResult cannot be checked at runtime.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        return existing.result as TResult;
      }
    }

    // Claim the key. The layer throws IdempotencyConflictError if another invocation got there first.
    const claimExpiresAt = Date.now() + config.inProgressExpiresAfterSeconds * 1000;
    await persistenceLayer.putRecord({ idempotencyKey, status: "IN_PROGRESS", expiresAt: claimExpiresAt, payloadHash });
    // Written when this call outlived its claim and another call took the key over. The layer then
    // leaves the newer record alone.
    const takenOver = (outcome: string) =>
      console.warn(
        `Idempotency: the claim on key "${idempotencyKey}" expired and another call took the key over before this one finished, so ${outcome}. Raise inProgressExpiresAfterSeconds above the longest run.`,
      );

    let result: TResult;
    try {
      result = await fn(event);
    } catch (error) {
      // Release the key so a retry can run.
      try {
        if (!(await persistenceLayer.deleteRecord(idempotencyKey, claimExpiresAt))) {
          takenOver("its claim was not released");
        }
      } catch {
        // The function's error is still the one to report; the claim expires on its own.
      }
      throw error;
    }

    try {
      const stored = await persistenceLayer.updateRecord(
        {
          idempotencyKey,
          status: "COMPLETED",
          expiresAt: Date.now() + config.expiresAfterSeconds * 1000,
          result,
          payloadHash,
        },
        claimExpiresAt,
      );
      if (!stored) {
        takenOver("its result was returned but not stored");
      }
    } catch (error) {
      // The function ran, so its result is returned and the IN_PROGRESS record is left in place:
      // deleting it would let a retry run the function a second time straight away.
      console.warn(
        `Idempotency: the result for key "${idempotencyKey}" was not stored. Retries get a conflict until the in-progress record expires, then run the function again.`,
        error,
      );
    }

    return result;
  };
}
