---
name: testing-workers-powertools
description: Test Workers Powertools end to end. Use when verifying the logger's wide events, metrics data points or idempotency replays in a running Worker, or when an example Worker must be checked under `cf dev`.
metadata:
  internal: true
---

# Testing Workers Powertools

`pnpm check` already runs every package's unit tests and both examples' tests inside workerd. This skill covers what those do not show: a real Worker answering real requests under `cf dev`. Each package's `README.md` is the spec for what its output should be.

## 1. Run the checks

```bash
pnpm install
pnpm check            # build, generate the examples' types, format, lint, typecheck, test
pnpm size             # gzipped size budgets
pnpm check-exports    # every exports-map path exists in dist
```

Done when all three exit 0. Record the test counts per package and example from the `pnpm check` output; a later run that reports fewer tests is a regression.

## 2. Start an example under `cf dev`

The examples import the packages through their `dist/`, so `pnpm build` (or step 1) comes first.

```bash
cd examples/hono-worker   # or examples/vanilla-worker
./node_modules/.bin/cf dev --port <FREE_PORT> --host 127.0.0.1 > dev.log 2>&1 &
```

Done when `dev.log` shows the local URL. Log lines appear in `dev.log`, never in HTTP responses. When finished, stop the `cf` process you started by its PID; its `vp` and `workerd` children exit with it.

## 3. Send the requests and read each line

| Request | Expected response | Expected line |
| --- | --- | --- |
| `POST /items` with `Idempotency-Key: k1`, `x-request-id: r1` and body `{"name":"Widget"}` | 201 | `"message":"Item created"`, `"requestId":"r1"`, `item.id` |
| The same request again | 201, same body | Hono: no `"Item created"`, because the stored response was replayed and the handler did not run. Vanilla: `"Item created"` again, because it logs after `makeIdempotent` returns the stored item; `itemCreated` is not recorded twice |
| `POST /items` with body `{}` | 400 | `"level":"warn"` |
| `GET /items/does-not-exist` | 404 | `"level":"warn"`, `"route":"/items/:id"` |
| `POST /items/does-not-exist/archive` (Hono only) | 200 | `"level":"warn"` on a 200 |
| `GET /boom` (Hono only) | 500 | `"level":"error"` and an `error` object with `name`, `message`, `stack` |

Every line must also have:

- exactly one JSON line per request;
- `requestId` equal to `x-request-id` when sent, else a fresh UUID, different on every request;
- `route` as the template, `status`, and a numeric `durationMs`;
- `service` equal to `POWERTOOLS_SERVICE_NAME` in the example's `cloudflare.config.ts`;
- the handler's fields (`item`, `items`) only on the line of the request that set them, so nothing leaks between requests.

Done when every row and every rule holds.

## What `cf dev` simulates

- **KV** is simulated and persisted under `.cloudflare/state`. Stored idempotency records show in Local Explorer at `<local URL>/cdn-cgi/local/explorer`.
- **Analytics Engine** accepts `writeDataPoint` and discards the point; there is nothing to query locally. The examples' tests check the written blobs with a spy on `env.METRICS.writeDataPoint`.
- **Pipelines** accepts `send()` and discards the records.

## Features the examples do not exercise

Redaction, `why`/`fix`/`link` on errors, sampling, the level floor, a second `emit()`, undeclared metric dimensions and the 250-point cap are covered by unit tests in `packages/<package>/tests/unit`. To check one of them, add or extend a test there and run it with `pnpm --filter @workers-powertools/<package> test` after `pnpm build`.

## Deployed testing

Deploying needs a Cloudflare account, so ask the user first. Then `cf auth login`, `pnpm --filter hono-worker deploy` (which provisions the KV namespace), and `cf observability tail --worker hono-worker` to stream the Workers Logs lines while you repeat step 3 against the deployed URL.
