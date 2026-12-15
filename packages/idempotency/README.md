# @workers-powertools/idempotency

Run a function once per idempotency key on Cloudflare Workers, and return the stored result to retries. Use it for webhooks, queue consumers, payment handlers and other events that can be delivered more than once.

Part of [Workers Powertools](../../README.md) — a developer toolkit for observability and reliability best practices on Cloudflare Workers, inspired by [Powertools for AWS Lambda](https://docs.powertools.aws.dev/lambda/typescript/latest/).

## What this guarantees and what it does not

With the D1 layer:

- While a call holds the claim on a key, no other call with that key runs the function. They get `IdempotencyConflictError` until it finishes, then the stored result.
- After the function returns, calls with that key get the stored result for `expiresAfterSeconds`, without running the function. If the result cannot be stored, they get `IdempotencyResultNotStoredError` for that time instead, still without running the function.
- At most one result is stored per key. A call that outlived its claim cannot overwrite the result of the call that took the key over, or delete its claim.
- If the function throws, the key is released and the next call runs it again.
- With payload validation on (off by default), a call that reuses a key with a different payload fails with `IdempotencyPayloadMismatchError` instead of getting another payload's result.

It does not guarantee:

- **One run across a crash.** If the Worker dies while the function runs (CPU limit, eviction, a deploy), the claim stays until `inProgressExpiresAfterSeconds` passes, and then a retry runs the function again. Make the side effect itself safe to repeat where you can, for example by passing the key to your payment provider.
- **One run if the function outlives its claim.** `inProgressExpiresAfterSeconds` (default 60) must be longer than the longest run you expect. No default can cover every run: an HTTP request has no wall-time limit while the client stays connected, and waiting on I/O does not count towards the CPU limit. When a run outlives its claim, a retry can take the key and run the function at the same time. The slow run's result is still returned to its own caller, with a `console.warn`, but it is not stored, and if it throws it does not release the newer claim. For a queue consumer, set the lifetime above the time one message can take; a consumer invocation can run for up to [15 minutes](https://developers.cloudflare.com/queues/platform/limits/).
- **One run with KV.** KV has no conditional write, and a write can take 60 seconds or more to reach other locations. Two first calls at the same time, or a retry served by another location within that window, can both run the function, and the check that keeps a slow run from overwriting a newer record is a read followed by a write, so it is best effort too. KV narrows duplicates; it does not prevent them. Use D1 when a duplicate is not acceptable.
- **A stored result.** When writing the result fails, it is tried once more, unless the result cannot be serialised. When it fails again, for any reason, from a result larger than the store allows to a storage outage, the result is still returned, a warning is logged, and a record that the call completed, without the result, is stored in its place. Later calls get `IdempotencyResultNotStoredError` until that record expires after `expiresAfterSeconds`, without running the function, even when the result would have fit and only the store was briefly down.
- **One run if storage is down after the function ran.** If the record that the call completed cannot be written either, the claim stays, so retries get a conflict until it expires, and then run the function again.
- **Clocks that agree.** Expiry is compared with the clock of the isolate that reads or claims the record, not the database's. Clock skew between isolates moves the moment a claim or result expires by that skew.

## Installation

```bash
pnpm add @workers-powertools/idempotency
```

`KVPersistenceLayer` is exported from `@workers-powertools/idempotency/kv` and `D1PersistenceLayer` from `@workers-powertools/idempotency/d1`.

## Quick start

### With D1

```typescript
import { makeIdempotent, IdempotencyConfig } from "@workers-powertools/idempotency";
import { D1PersistenceLayer } from "@workers-powertools/idempotency/d1";

let persistenceLayer: D1PersistenceLayer | undefined;

const processPayment = makeIdempotent(
  async (event: { orderId: string; amount: number }) => {
    const result = await chargeCustomer(event);
    return { paymentId: result.id, status: "success" };
  },
  {
    get persistenceLayer() {
      if (!persistenceLayer) throw new Error("persistenceLayer not initialised");
      return persistenceLayer;
    },
    config: new IdempotencyConfig({ eventKeyPath: "orderId" }),
  },
);

export default {
  async fetch(request: Request, env: Env) {
    persistenceLayer ??= new D1PersistenceLayer({ binding: env.DB });
    const event = (await request.json()) as { orderId: string; amount: number };
    return Response.json(await processPayment(event));
  },
};
```

Create the table once, with a migration or by calling `await persistenceLayer.initialize()` during setup:

```sql
CREATE TABLE IF NOT EXISTS idempotency_records (
  idempotency_key TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  result TEXT,
  payload_hash TEXT
);
```

### In a queue consumer

Pass the message body, or a stable part of it, not the `Message` itself. A `Message` carries delivery metadata such as `attempts`, which changes on every redelivery, so with payload validation on every redelivery after a success would throw `IdempotencyPayloadMismatchError` until the message reached the dead-letter queue.

```typescript
import { IdempotencyResultNotStoredError } from "@workers-powertools/idempotency";

type OrderMessage = { orderId: string; amount: number };

const fulfilOrder = makeIdempotent(
  async (body: OrderMessage) => {
    await fulfil(body);
    return { fulfilled: body.orderId };
  },
  {
    get persistenceLayer() {
      if (!persistenceLayer) throw new Error("persistenceLayer not initialised");
      return persistenceLayer;
    },
    // Longer than one message can take, so a redelivery does not run it alongside a slow first run.
    config: new IdempotencyConfig({ eventKeyPath: "orderId", inProgressExpiresAfterSeconds: 900 }),
  },
);

export default {
  async queue(batch: MessageBatch<OrderMessage>, env: Env) {
    persistenceLayer ??= new D1PersistenceLayer({ binding: env.DB });
    for (const message of batch.messages) {
      try {
        await fulfilOrder(message.body);
        message.ack();
      } catch (error) {
        if (error instanceof IdempotencyResultNotStoredError) {
          // An earlier delivery fulfilled the order; only its result was not stored.
          message.ack();
        } else {
          // Includes IdempotencyConflictError while another delivery is still running.
          message.retry();
        }
      }
    }
  },
};
```

### With KV

```typescript
import { KVPersistenceLayer } from "@workers-powertools/idempotency/kv";

persistenceLayer ??= new KVPersistenceLayer({ binding: env.IDEMPOTENCY_KV });
```

Read the KV limits below before using it for anything where a duplicate costs money.

### With Hono

Use `injectIdempotency` from [`@workers-powertools/hono`](../hono#injectidempotencyoptions). It takes the key from a request header and stores the response.

## How it works

1. The key is the SHA-256 hash of the value at `eventKeyPath`. An object or array there is serialised as JSON with sorted keys first, so it can serve as a compound key. A missing, `null` or empty value throws `IdempotencyInvalidEventError` before anything is stored or run.
2. If a live record exists: an `IN_PROGRESS` record throws `IdempotencyConflictError`; a `COMPLETED` record returns its stored result, including `undefined`; a `COMPLETED_WITHOUT_RESULT` record throws `IdempotencyResultNotStoredError`. With payload validation on, a completed record whose payload hash differs throws `IdempotencyPayloadMismatchError` instead.
3. Otherwise the call claims the key with an `IN_PROGRESS` record that expires after `inProgressExpiresAfterSeconds`, then runs the function.
4. On success the claim is replaced by a `COMPLETED` record with the result, which expires `expiresAfterSeconds` after the function returned. If that write throws, it is tried once more, except when it threw a `TypeError`, which is what `JSON.stringify` throws for a result it cannot hold. If it still fails, the claim is replaced by a `COMPLETED_WITHOUT_RESULT` record with the same lifetime instead, and if that throws too, the claim is left to expire. On failure the claim is deleted and the error is rethrown. All of these happen only while the stored record is still this call's claim; if another call has taken the key over, nothing is written or deleted and a warning is logged. If the delete fails, the function's error is still the one thrown.

Results are stored as JSON, so a replay returns the JSON round trip: a `Date` comes back as a string and a `Map` as `{}`. KV values are limited to 25 MiB and D1 rows to 2,000,000 bytes.

### Results that cannot be stored

A result larger than the store allows, or one JSON cannot hold, is returned to its caller, and a `COMPLETED_WITHOUT_RESULT` record takes its place for `expiresAfterSeconds`. This package reacts to the failed write; it does not check sizes itself, so a result that fails to store twice for another reason, such as an outage, gets the same record. Later calls get `IdempotencyResultNotStoredError`, which means the function ran and finished; do not treat it as a failure. In a queue consumer, ack the message.

To keep part of the result, pass `resultSummary` to `makeIdempotent`. It receives the result and returns a small object, which is stored in the result's place and comes back as the error's `summary`. If it throws, or returns something that cannot be stored either, the record is written without a summary and a warning is logged:

```typescript
const createInvoice = makeIdempotent(renderInvoice, {
  persistenceLayer,
  config,
  // Keep the ID when the rendered invoice is too large to store.
  resultSummary: (invoice) => ({ invoiceId: invoice.id }),
});
```

Keys are not namespaced per function. Two wrapped functions that share a store and can see the same key value must use separate stores: a different `keyPrefix` for KV or `tableName` for D1.

### Keys and payloads as JSON

Keys built from objects or arrays, and the payload hash, use JSON, so values JSON cannot tell apart give the same key or hash: `Map` and `Set` become `{}`, `NaN` and `Infinity` become `null`, `-0` becomes `0`, and object properties that are `undefined` are dropped. A key value is also used as text, so the number `1` and the string `"1"` at `eventKeyPath` give the same key. A `BigInt` or a circular reference in the key, or in the event when payload validation is on, throws `IdempotencyInvalidEventError` before the key is claimed.

## Configuration

`new IdempotencyConfig(options)`:

| Option | Default | Description |
| --- | --- | --- |
| `eventKeyPath` | (required) | Dot-notation path to the key in the event, such as `"body.orderId"`. Reads own properties only. |
| `expiresAfterSeconds` | `3600` | How long a stored result is returned to retries. |
| `inProgressExpiresAfterSeconds` | `60` | How long a claim blocks the key. Set it above the longest time the function runs; after it, a retry may run the function alongside the first call. |
| `payloadValidationEnabled` | `false` | Reject a call that reuses a key with a different payload. The hash covers the whole event as JSON with sorted keys, so pass only the stable payload: delivery metadata in the event, such as a queue message's `attempts`, makes every redelivery fail. |

Both lifetimes must be positive numbers, or the constructor throws a `RangeError`.

## Errors

| Error | When |
| --- | --- |
| `IdempotencyConflictError` | Another call holds the key: it is running, or it died less than `inProgressExpiresAfterSeconds` ago. Retry later with the same key. |
| `IdempotencyPayloadMismatchError` | The key was used before with a different payload. Retrying will not help; use a new key. |
| `IdempotencyInvalidEventError` | The event gives no usable key, or the key or event cannot be serialised to JSON. Nothing was stored or run. |
| `IdempotencyResultNotStoredError` | The function already ran for this key, but its result could not be stored. It does not run again until the record expires. `summary` holds what `resultSummary` returned, or `undefined`. |
| `IdempotencyMalformedRecordError` | A live stored record cannot be read. The key stays blocked until the record expires, or until it is deleted if its expiry cannot be read either, because an unreadable record may stand for work that already ran. Any other error from the store, such as an outage, is passed through as it is. |

### Removing a stored record

To unblock a key by hand, for example after `IdempotencyMalformedRecordError`, delete its record. The stored key is the SHA-256 of the key value as hex: of the text at `eventKeyPath` (sorted JSON for an object or array), or for the Hono middleware, of the header value.

```bash
KEY=$(printf %s 'order-123' | shasum -a 256 | cut -d' ' -f1)
# D1, by database ID (`cf d1 list` shows it)
cf d1 query <DATABASE_ID> --sql "DELETE FROM idempotency_records WHERE idempotency_key = ?" --params "$KEY"
# KV, under the layer's keyPrefix, by namespace ID (`cf kv namespaces list` shows it)
cf kv keys delete "idempotency:$KEY" --namespace-id <NAMESPACE_ID>
```

Both act on the deployed resources, and `cf kv keys delete` asks for confirmation.

Deleting a record lets the next call run the function again, so check first that the work it stands for did not happen.

## Persistence layers

### `D1PersistenceLayer({ binding, tableName? })`

`putRecord` inserts the claim, or takes over an expired row, in one `INSERT ... ON CONFLICT DO UPDATE ... WHERE` statement. D1 runs each statement atomically, so when a live row exists nothing changes and the claim fails. `updateRecord` and `deleteRecord` add `AND status = 'IN_PROGRESS' AND expires_at = ?` with the claim's expiry, so they change nothing once another call has taken the key over. `tableName` defaults to `idempotency_records` and must be a plain SQL identifier.

Expired rows are not deleted; a later claim on the same key overwrites them. To reclaim storage, run `DELETE FROM idempotency_records WHERE expires_at <= ?` with the current time in milliseconds from a Cron Trigger.

### `KVPersistenceLayer({ binding, keyPrefix? })`

Records are stored as JSON under `${keyPrefix}:<hash>`, where `<hash>` is the hex SHA-256 of the key and `keyPrefix` defaults to `idempotency`. To find the record for a key, hash it first: `printf %s "$KEY" | shasum -a 256`. The KV TTL is the record's remaining lifetime, at least 60 seconds because KV rejects less; the stored `expiresAt` decides when a record stops counting. See the KV limit above.

KV allows [one write per key per second](https://developers.cloudflare.com/kv/api/write-key-value-pairs/#limits-to-kv-writes-to-the-same-key) and rejects more with `429 Too Many Requests`:

- A 429 on the claim means another request wrote the key within the last second, so `putRecord` throws `IdempotencyConflictError` instead of retrying.
- A 429 on the result write or the release is retried after a second, up to three attempts. So a function that finishes in under a second waits about a second for its result to be stored, inside the request or queue invocation, before the call returns. A queue consumer that handles a batch one message at a time adds about a second per message; handle messages concurrently, or use D1.
- Each write after the function ran has those retries: the result write, its second try, and the record that the call completed, written again without the summary if the write with it fails. If every one of them keeps getting 429s, a call waits up to 8 seconds in total, or 6 without `resultSummary`, plus the time of the reads and writes.
- Other errors are not retried.

`updateRecord` and `deleteRecord` read the record first and act only if it is still the caller's claim, or is gone. Another request can write between that read and the write, and the read can be stale, so this check is best effort.

### Custom layers

Implement `PersistenceLayer`:

- `getRecord(key)` returns the record with its status, which is `IN_PROGRESS`, `COMPLETED` or `COMPLETED_WITHOUT_RESULT`. It returns `undefined` for a missing or expired record (`expiresAt` at or before now) and throws `IdempotencyMalformedRecordError` for a live record it cannot read, never `undefined`.
- `putRecord(record)` writes the `IN_PROGRESS` claim. It must replace an expired record and throw `IdempotencyConflictError` when a live one exists. Only a store that makes that check and the write atomic prevents concurrent runs.
- `updateRecord(record, claimExpiresAt)` replaces the claim with the `COMPLETED` record, or with a `COMPLETED_WITHOUT_RESULT` record after that write threw, only if the stored record is still `IN_PROGRESS` with `expiresAt` equal to `claimExpiresAt`. It returns `true` if it wrote and `false` if it changed nothing. After it throws, it is called again with the same record, so a write that took effect before throwing must make the next call return `false`; the condition does that. A `TypeError` from it is not tried again, because `JSON.stringify` throws one for a result it cannot hold.
- `deleteRecord(key, claimExpiresAt)` deletes the claim under the same condition and returns `true` or `false` the same way.

Without the condition on `updateRecord` and `deleteRecord`, a call that outlives its claim can overwrite or delete the record of the call that took the key over.

## Upgrading from 0.x

Records keep the 0.x field names: `idempotencyKey`, `status`, `expiresAt` (ms), `result` and `payloadHash` (D1 columns `idempotency_key`, `status`, `expires_at`, `result`, `payload_hash`), and the D1 schema is unchanged. Records written by 0.x behave like this:

- A `COMPLETED` record is replayed. 0.x dropped the payload hash on completion, so payload validation skips it.
- An `IN_PROGRESS` record keeps the full `expiresAfterSeconds` lifetime it was written with, and gives `IdempotencyConflictError` until then, whatever its payload hash.
- A record whose key came from an object or array at `eventKeyPath` is not found: 0.x turned `["a", "b"]` into `a,b` and every object into `[object Object]`, and 1.0 uses sorted JSON. The function runs again for those keys once.
- A record with status `EXPIRED`, which 0.x's type allowed, is treated as absent.

Custom layers must add the `claimExpiresAt` argument and return value to `updateRecord` and `deleteRecord`, and store and return the `COMPLETED_WITHOUT_RESULT` status (see above).

## API

| Export | Description |
| --- | --- |
| `makeIdempotent(fn, options)` | Wrap an async function with idempotency protection. `options` takes `persistenceLayer`, `config` and an optional `resultSummary` |
| `IdempotencyConfig` | `eventKeyPath`, `expiresAfterSeconds`, `inProgressExpiresAfterSeconds`, `payloadValidationEnabled` |
| `IdempotencyConflictError` | Thrown while another call holds the key |
| `IdempotencyPayloadMismatchError` | Thrown when a key is reused with a different payload |
| `IdempotencyInvalidEventError` | Thrown when the event gives no usable key or cannot be serialised |
| `IdempotencyMalformedRecordError` | Thrown when a live stored record cannot be read |
| `IdempotencyResultNotStoredError` | Thrown when the function already ran for the key but its result could not be stored |
| `KVPersistenceLayer` | KV-backed persistence (import from `/kv`) |
| `D1PersistenceLayer` | D1-backed persistence (import from `/d1`) |
| `PersistenceLayer` | Interface for custom persistence implementations |
