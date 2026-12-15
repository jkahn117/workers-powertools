---
"@workers-powertools/idempotency": major
"@workers-powertools/hono": major
---

Make idempotency correct enough for 1.0.

`@workers-powertools/idempotency`:

- Payload validation now works and is on by default. A call that reuses a key with a different payload throws the new `IdempotencyPayloadMismatchError`; before, the hash was stored and never compared, and it was dropped when the record completed. Set `payloadValidationEnabled: false` to keep the old behaviour. The hash covers the whole event as JSON with sorted keys.
- New `inProgressExpiresAfterSeconds` option, default 60. An `IN_PROGRESS` record now expires on its own, so a Worker that dies mid-run blocks retries for that long instead of for `expiresAfterSeconds`. `expiresAfterSeconds` now counts from when the function returned.
- A function that returns `undefined` is no longer run again on the next call.
- If storing the result fails after the function ran, the result is returned with a `console.warn`, and the claim is kept instead of deleted, so a retry does not run the function straight away. If deleting the claim fails after the function threw, the function's error is thrown, not the storage error.
- `D1PersistenceLayer.putRecord` claims a key atomically with one conditional statement and takes over expired rows; before, an expired row made the claim fail, and a request that read an expired row could delete a newer claim. `tableName` must be a plain SQL identifier.
- `KVPersistenceLayer` never passes an `expirationTtl` below KV's minimum of 60 seconds, which made writes fail for records with less than a minute left, retries writes that KV rejects with a 429 for writing one key twice within a second, and no longer deletes expired records on read. Its README states that KV cannot prevent two concurrent first calls from both running.
- Stored records are validated when read. An expired record is absent whatever it holds; a live record that cannot be read throws, and the key stays blocked until it expires.
- A key taken from an object at `eventKeyPath` is serialised with sorted keys instead of becoming `"[object Object]"`, which made every such event share one key. An empty-string key throws, and `eventKeyPath` reads own properties only.
- `IdempotencyConfig` throws for a non-positive or non-finite lifetime and for an empty `eventKeyPath`.
- Record field names and the D1 schema are unchanged, and records written by 0.x are read as before.

`@workers-powertools/hono`:

- `injectIdempotency` stores only responses with a status below 400. A 4xx or 5xx response, a thrown error, or an error that `onError` turned into a 2xx releases the key so a retry runs the handler; before, they were stored and replayed.
- Replays return the stored status, all headers except `Set-Cookie`, and the body byte for byte; before, only the content type was kept, binary bodies were corrupted, and a stored 204 failed with a 500.
- With payload validation on, a key reused with a different method, path, query string or body gets 422; before, the middleware hashed only the key, so validation never caught anything.
- Responses stored by 0.x are still replayed until they expire.
- The peer range for `@workers-powertools/idempotency` is now `^1.0.0`.
