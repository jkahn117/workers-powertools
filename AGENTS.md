# workers-powertools

Observability and reliability libraries for Cloudflare Workers: a request-scoped wide-event logger, business metrics, idempotency, and Hono middleware for each, published as `@workers-powertools/*`.

## Read first

- `VISION.md`: what this project is for and what it refuses to become. Test scope against its "aligns when" and "resisted when" lines.
- `docs/later.md`: the current slice (`Now:`) and parked work.

## Commands

- `pnpm check`: the full check. It builds the packages, then runs format check, lint, typecheck and tests. Run it before calling work done.
- `pnpm size` and `pnpm check-exports` run after a build; CI runs both after `pnpm check`.
- Tests and type-aware lint resolve workspace packages through their `dist/`, so build first. `pnpm check` and `pnpm test` do.
- The examples are outside `pnpm check`. They test on Vitest 4 with `@cloudflare/vitest-pool-workers`, which does not support the Vitest 5 that Vite+ ships: `pnpm --filter hono-worker test`.

## Layout

- The root `vite.config.ts` holds format and lint settings. Each package's `vite.config.ts` holds its `pack` entries and `test` config. A new subpath export needs an entry there and in the package's `exports` map.

## Constraints

- Core packages (`logger`, `metrics`, `idempotency`, `commons`) have zero external runtime dependencies. A workspace package may depend on another (only `metrics` uses `commons`); any other `dependencies` entry needs a written reason. `devDependencies` and `peerDependencies` are exempt.
- Framework adapters such as `hono` take the framework and the core packages as `peerDependencies`, never `dependencies`.
- Check a dependency's own tree before adding it; transitive bloat counts.
- Each package has a gzipped size budget, checked by `pnpm size` on each export plus the chunks it imports. Justify any change that grows a package by more than 10%. The logger's main entry also stays at or under 2 KB, which is why its `pack.minify` removes whitespace.

  | Package       | Budget |
  | ------------- | ------ |
  | `commons`     | 2 KB   |
  | `logger`      | 6 KB   |
  | `metrics`     | 4 KB   |
  | `idempotency` | 6 KB   |
  | `hono`        | 4 KB   |

- When a package changes, update its `README.md` and add a changeset (`pnpm changeset`).
- Use pnpm only.

## Toolchain

- Vite+ (`vp`) runs format, lint, typecheck, tests, and the library build (`vp pack`). Configuration lives in `vite.config.ts`; lint rules come from `@cloudflare/oxlint-config`.
- Upgrade `vite-plus` and `@cloudflare/oxlint-config` together; the preset's peer range names the `vite-plus` versions it supports.
- Don't install `oxlint` or `oxfmt` directly. Vite+ ships its own copies, and a second copy crashes `vp`.

## Decisions

Before changing an area, read its entries in `docs/decisions.md`.
