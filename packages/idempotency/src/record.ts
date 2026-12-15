import { IdempotencyMalformedRecordError } from "./errors";
import type { IdempotencyRecord } from "./persistence";

export function malformedRecordError(idempotencyKey: string): Error {
  return new IdempotencyMalformedRecordError(idempotencyKey);
}

/**
 * Validates a record read back from storage. Returns `undefined` when the record has expired,
 * whatever else it holds, and throws when a live record is malformed: a record that cannot be
 * read may stand for work that already ran, so it is never treated as absent.
 */
export function parseRecord(value: unknown, idempotencyKey: string, now: number): IdempotencyRecord | undefined {
  if (typeof value !== "object" || value === null) {
    throw malformedRecordError(idempotencyKey);
  }
  const expiresAt = "expiresAt" in value ? value.expiresAt : undefined;
  const status = "status" in value ? value.status : undefined;
  const payloadHash = "payloadHash" in value ? (value.payloadHash ?? undefined) : undefined;

  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) {
    throw malformedRecordError(idempotencyKey);
  }
  // 0.x's IdempotencyStatus type allowed EXPIRED, so custom code may have stored it; this package
  // never wrote it.
  if (expiresAt <= now || status === "EXPIRED") {
    return undefined;
  }
  if (
    (status !== "IN_PROGRESS" && status !== "COMPLETED" && status !== "COMPLETED_WITHOUT_RESULT") ||
    !("idempotencyKey" in value) ||
    value.idempotencyKey !== idempotencyKey ||
    (payloadHash !== undefined && typeof payloadHash !== "string")
  ) {
    throw malformedRecordError(idempotencyKey);
  }

  return { idempotencyKey, status, expiresAt, result: "result" in value ? value.result : undefined, payloadHash };
}
