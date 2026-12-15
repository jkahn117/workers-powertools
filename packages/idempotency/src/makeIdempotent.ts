import type { IdempotencyConfig } from "./config";
import { IdempotencyConflictError, IdempotencyPayloadMismatchError, IdempotencyResultNotStoredError } from "./errors";
import type { IdempotencyStatus, PersistenceLayer } from "./persistence";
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
    /**
     * Returns a small object to keep when the result cannot be stored, because it is too large for
     * the store, cannot be serialised, or its write failed twice. It is stored in the record that the
     * call completed, and later calls get `IdempotencyResultNotStoredError` with it as `summary`.
     * Without this option, or when it throws or returns something that cannot be stored either, that
     * record is still written, with no summary.
     */
    resultSummary?: (result: TResult) => Record<string, unknown>;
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
      if (existing.status === "COMPLETED_WITHOUT_RESULT") {
        throw new IdempotencyResultNotStoredError(idempotencyKey, existing.result);
      }
    }

    // Claim the key. The layer throws IdempotencyConflictError if another invocation got there first.
    const claimExpiresAt = Date.now() + config.inProgressExpiresAfterSeconds * 1000;
    await persistenceLayer.putRecord({ idempotencyKey, status: "IN_PROGRESS", expiresAt: claimExpiresAt, payloadHash });
    const warn = (message: string, ...errors: Array<unknown>) =>
      console.warn(`Idempotency: key "${idempotencyKey}": ${message}`, ...errors);
    // Written when this call outlived its claim and another call took the key over. The layer then
    // leaves the newer record alone.
    const takenOver = (outcome: string) =>
      warn(
        `claim expired and another call took the key, so ${outcome}. Raise inProgressExpiresAfterSeconds above the longest run.`,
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

    const complete = (status: IdempotencyStatus, value: unknown) =>
      persistenceLayer.updateRecord(
        {
          idempotencyKey,
          status,
          expiresAt: Date.now() + config.expiresAfterSeconds * 1000,
          result: value,
          payloadHash,
        },
        claimExpiresAt,
      );
    // Errors from the result write. The first is the reason the result was not stored.
    const failures: Array<unknown> = [];
    let stored: boolean | undefined;
    // The write is fenced to the claim, so repeating it is safe. A result JSON cannot hold makes
    // JSON.stringify throw a TypeError on every try, so only other errors get a second try.
    for (let attempt = 0; attempt < 2 && stored === undefined; attempt++) {
      try {
        stored = await complete("COMPLETED", result);
      } catch (error) {
        failures.push(error);
        if (error instanceof TypeError) {
          break;
        }
      }
    }
    if (stored === undefined) {
      // The result is too large for the store or cannot be serialised, or the store is down. A
      // record that the call completed, without the result, stops a retry from running the
      // function again once the claim expires. It is fenced to the claim like the result.
      let summary: unknown;
      try {
        summary = options.resultSummary?.(result);
      } catch (error) {
        warn("resultSummary threw; no summary stored.", error);
      }
      try {
        try {
          stored = await complete("COMPLETED_WITHOUT_RESULT", summary);
        } catch (error) {
          // A summary that cannot be stored must not cost the record.
          if (summary === undefined) {
            throw error;
          }
          stored = await complete("COMPLETED_WITHOUT_RESULT", undefined);
        }
      } catch (error) {
        // Storage is unavailable. The function ran, so its result is returned and the IN_PROGRESS
        // record is left in place: deleting it would let a retry run the function again straight away.
        warn("result not stored; retries conflict until the claim expires, then run again.", failures[0], error);
        return result;
      }
      if (stored) {
        warn(
          "result not stored, only that the call completed; retries get IdempotencyResultNotStoredError until it expires.",
          failures[0],
        );
      }
    }
    if (!stored) {
      if (failures.length) {
        // The failed write may have committed before it threw, which also removes the claim.
        warn(
          "result write failed, then the claim was gone: the result may be stored, or another call took the key.",
          failures[0],
        );
      } else {
        takenOver("its result was returned but not stored");
      }
    }

    return result;
  };
}
