# @workers-powertools/idempotency

## 1.0.0

### Major Changes

- 0081293: Make idempotency correct enough for 1.0.

  Breaking changes:

  - `PersistenceLayer.updateRecord(record, claimExpiresAt)` and `deleteRecord(idempotencyKey, claimExpiresAt)` take the claim's `expiresAt` and return `Promise<boolean>`. They must act only while the stored record is still `IN_PROGRESS` with that `expiresAt`, and return `false` without changing anything otherwise. The rest of the contract for custom layers is now written down too: `putRecord` must replace an expired record and throw `IdempotencyConflictError` for a live one, and `getRecord` must throw, not return `undefined`, for a live record it cannot read.
  - `IdempotencyStatus` no longer includes `"EXPIRED"`. No version of this package wrote it; the bundled layers still read a stored `EXPIRED` record as absent.
  - `IdempotencyStatus` gains `"COMPLETED_WITHOUT_RESULT"`, written when a result cannot be stored (see below). A custom layer must store it and return it from `getRecord`.
  - Keys taken from an object or array at `eventKeyPath` are now JSON with sorted keys: 0.x turned `["a", "b"]` into `a,b` and every object into `[object Object]`. Records 0.x stored under such keys are not found after the upgrade, so the function runs again once for each.
  - A missing, `null` or empty key throws `IdempotencyInvalidEventError` instead of a plain `Error`, and an empty string is no longer a key.
  - A live record that cannot be read throws `IdempotencyMalformedRecordError` instead of a plain `Error`.

  Other changes:

  - A run that outlives `inProgressExpiresAfterSeconds` can no longer overwrite the result of the run that took the key over, or delete its claim or completed record. Its result is still returned to its caller, with a `console.warn`. On D1 this is part of the `UPDATE` and `DELETE` statements; on KV it is a read before the write, so best effort.
  - New `inProgressExpiresAfterSeconds` option, default 60. An `IN_PROGRESS` record now expires on its own, so a Worker that dies mid-run blocks retries for that long instead of for `expiresAfterSeconds`. Set it above the longest run: when a run outlives it, a retry can run the function at the same time. `expiresAfterSeconds` now counts from when the function returned.
  - Payload validation now works when turned on. It stays off by default, as in 0.x. A call that reuses a key with a different payload throws the new `IdempotencyPayloadMismatchError` once the first call has completed; while it is still running, the call gets `IdempotencyConflictError`. Before, the hash was stored and never compared. The hash covers the whole event as JSON with sorted keys, so pass a queue consumer `message.body`, not the `Message`: its `attempts` changes on every delivery and would make every redelivery fail.
  - A function that returns `undefined` is no longer run again on the next call.
  - If storing the result fails after the function ran, the write is tried once more, unless it threw a `TypeError`, which is what `JSON.stringify` throws for a result it cannot hold, such as one with a `BigInt`. If it still fails, for example because the result is larger than the store allows, or because storage was down for both tries, the result is returned with a `console.warn` and a `COMPLETED_WITHOUT_RESULT` record is stored in its place for `expiresAfterSeconds`. Later calls with the key get the new `IdempotencyResultNotStoredError` and the function does not run again, even if the result would have fit. The new `resultSummary` option of `makeIdempotent` picks a small object to keep in that record, returned as the error's `summary`; if it throws or returns something that cannot be stored, the record is stored without it. Only if that write fails too is the claim kept, so a retry gets a conflict until it expires. Before, the claim was kept in both cases, and once it expired a retry ran the function a second time. If deleting the claim fails after the function threw, the function's error is thrown, not the storage error.
  - A BigInt or a circular reference in the key, or in the event with validation on, throws `IdempotencyInvalidEventError` before the key is claimed.
  - `D1PersistenceLayer.putRecord` claims a key atomically with one conditional statement and takes over expired rows; before, an expired row made the claim fail, and a request that read an expired row could delete a newer claim. `tableName` must be a plain SQL identifier.
  - `KVPersistenceLayer` never passes an `expirationTtl` below KV's minimum of 60 seconds, which made writes fail for records with less than a minute left, and no longer deletes expired records on read. A 429 on the claim write now throws `IdempotencyConflictError`, because it means another request just wrote the key. A 429 on the result write or release is retried after a second, so a function that finishes in under a second waits about a second for its result to be stored; the layer does not retry other errors. Its README states that KV cannot prevent two concurrent first calls from both running.
  - Stored records are validated when read. An expired record is absent whatever it holds.
  - `IdempotencyConfig` throws for a non-positive or non-finite lifetime and for an empty `eventKeyPath`, and `eventKeyPath` reads own properties only.
  - The D1 schema and record field names are unchanged. A `COMPLETED` record written by 0.x is replayed; an `IN_PROGRESS` one blocks the key for the `expiresAfterSeconds` it was written with, and gives a conflict, not a payload mismatch, even with validation on.

### Patch Changes

- 6883974: Drop the unused `@workers-powertools/commons` dependency.

- ed462cf: The README now configures Workers with `cloudflare.config.ts` and uses the `cf` CLI instead of Wrangler.

## 0.2.0

### Minor Changes

- Add wide events, deprecate tracer, other fixes

### Patch Changes

- Updated dependencies
  - @workers-powertools/commons@0.2.0

## 0.1.1

### Patch Changes

- Add README to each package with usage examples, API reference, and installation instructions.
- Updated dependencies
  - @workers-powertools/commons@0.1.1

## 0.1.0

### Minor Changes

- Initial release - 0.1.0. Note that this package is highly experimental and subject to change.

### Patch Changes

- Updated dependencies
  - @workers-powertools/commons@0.1.0
