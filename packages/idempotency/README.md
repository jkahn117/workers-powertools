# @workers-powertools/idempotency

Run a function once per idempotency key on Cloudflare Workers, and return the stored result to retries. Use it for webhooks, queue consumers, payment handlers and other events that can be delivered more than once.

Part of [Workers Powertools](../../README.md) — a developer toolkit for observability and reliability best practices on Cloudflare Workers, inspired by [Powertools for AWS Lambda](https://docs.powertools.aws.dev/lambda/typescript/latest/).

## What this guarantees and what it does not

With the D1 layer:

- Concurrent calls with the same key never both run the function. One claims the key; the others get `IdempotencyConflictError` until it finishes, then the stored result.
- After the function returns, calls with that key get the stored result for `expiresAfterSeconds`, without running the function.
- If the function throws, the key is released and the next call runs it again.
- With payload validation on (the default), a call that reuses a key with a different payload fails with `IdempotencyPayloadMismatchError` instead of getting another payload's result.

It does not guarantee:

- **Exactly once across a crash.** If the Worker dies while the function runs (CPU limit, eviction, a deploy), the claim stays until `inProgressExpiresAfterSeconds` passes, and then a retry runs the function again. Make the side effect itself safe to repeat where you can, for example by passing the key to your payment provider.
- **One run if the function outlives its claim.** If the function runs longer than `inProgressExpiresAfterSeconds`, a retry can run it concurrently. Set the lifetime above your longest run.
- **One run with KV.** KV has no conditional write, and a write can take 60 seconds or more to reach other locations. Two first calls at the same time, or a retry served by another location within that window, can both run the function. KV narrows duplicates; it does not prevent them. Use D1 when a duplicate is not acceptable.
- **A stored result if storage fails after the function ran.** The result is still returned, and a warning is logged. The claim stays, so retries get a conflict until it expires, and then run the function again.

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

### With KV

```typescript
import { KVPersistenceLayer } from "@workers-powertools/idempotency/kv";

persistenceLayer ??= new KVPersistenceLayer({ binding: env.IDEMPOTENCY_KV });
```

### With Hono

Use `injectIdempotency` from [`@workers-powertools/hono`](../hono#injectidempotencyoptions). It takes the key from a request header and stores the response.

## How it works

1. The key is the SHA-256 hash of the value at `eventKeyPath`. An object or array there is serialised with sorted keys first, so it can serve as a compound key. A missing, `null` or empty value throws before anything is stored or run.
2. If a live record exists: a `COMPLETED` record returns its stored result, including `undefined`; an `IN_PROGRESS` record throws `IdempotencyConflictError`. With payload validation on, a record whose payload hash differs throws `IdempotencyPayloadMismatchError` first.
3. Otherwise the call claims the key with an `IN_PROGRESS` record that expires after `inProgressExpiresAfterSeconds`, then runs the function.
4. On success the record becomes `COMPLETED` with the result, and expires `expiresAfterSeconds` after the function returned. On failure the record is deleted and the error is rethrown. If that delete fails, the function's error is still the one thrown.

Results are stored as JSON, so a replay returns the JSON round trip: a `Date` comes back as a string and a `Map` as `{}`. A result too large for the store is not saved (see the last point under "does not guarantee"). KV values are limited to 25 MiB and D1 rows to 2 MB.

Keys are not namespaced per function. Two wrapped functions that share a store and can see the same key value must use separate stores: a different `keyPrefix` for KV or `tableName` for D1.

## Configuration

`new IdempotencyConfig(options)`:

| Option | Default | Description |
| --- | --- | --- |
| `eventKeyPath` | (required) | Dot-notation path to the key in the event, such as `"body.orderId"`. Reads own properties only. |
| `expiresAfterSeconds` | `3600` | How long a stored result is returned to retries. |
| `inProgressExpiresAfterSeconds` | `60` | How long a claim blocks the key. After this, a retry may run the function, so set it above the longest time the function runs. |
| `payloadValidationEnabled` | `true` | Reject a call that reuses a key with a different payload. The hash covers the whole event as JSON with sorted keys; pass only the stable payload, not delivery metadata such as an attempt counter. |

Both lifetimes must be positive numbers, or the constructor throws a `RangeError`.

## Errors

| Error | When |
| --- | --- |
| `IdempotencyConflictError` | Another call holds the key: it is running, or it died less than `inProgressExpiresAfterSeconds` ago. Retry later. |
| `IdempotencyPayloadMismatchError` | The key was used before with a different payload. Retrying will not help; use a new key. |
| `Error` (malformed record) | A live stored record cannot be read. The key stays blocked until the record expires or is deleted, because an unreadable record may stand for work that already ran. |

## Persistence layers

### `D1PersistenceLayer({ binding, tableName? })`

`putRecord` inserts the claim, or takes over an expired row, in one `INSERT ... ON CONFLICT DO UPDATE ... WHERE` statement. D1 runs each statement atomically, so when a live row exists nothing changes and the claim fails. `tableName` defaults to `idempotency_records` and must be a plain SQL identifier.

Expired rows are not deleted; a later claim on the same key overwrites them. To reclaim storage, run `DELETE FROM idempotency_records WHERE expires_at <= ?` with the current time in milliseconds from a Cron Trigger.

### `KVPersistenceLayer({ binding, keyPrefix? })`

Records are stored as JSON under `${keyPrefix}:${key}` (`keyPrefix` defaults to `idempotency`). The KV TTL is the record's remaining lifetime, at least 60 seconds because KV rejects less; the stored `expiresAt` decides when a record stops counting. KV allows one write per key per second, so a write rejected with a 429 is retried after a second, up to three attempts. See the KV limit above.

### Custom layers

Implement `PersistenceLayer`. `getRecord` returns `undefined` for a missing or expired record (`expiresAt` at or before now) and should throw for a malformed live one. `putRecord` must throw `IdempotencyConflictError` when a live record exists; only a store that makes that check and the write atomic prevents concurrent runs.

## Stored records

Records keep the 0.x field names: `idempotencyKey`, `status`, `expiresAt` (ms), `result` and `payloadHash` (D1 columns `idempotency_key`, `status`, `expires_at`, `result`, `payload_hash`). Records written by 0.x are read as before. They have no payload hash, so payload validation skips them. An `IN_PROGRESS` record written by 0.x keeps the full `expiresAfterSeconds` lifetime it was written with.

## API

| Export | Description |
| --- | --- |
| `makeIdempotent(fn, options)` | Wrap an async function with idempotency protection |
| `IdempotencyConfig` | `eventKeyPath`, `expiresAfterSeconds`, `inProgressExpiresAfterSeconds`, `payloadValidationEnabled` |
| `IdempotencyConflictError` | Thrown while another call holds the key |
| `IdempotencyPayloadMismatchError` | Thrown when a key is reused with a different payload |
| `KVPersistenceLayer` | KV-backed persistence (import from `/kv`) |
| `D1PersistenceLayer` | D1-backed persistence (import from `/d1`) |
| `PersistenceLayer` | Interface for custom persistence implementations |
