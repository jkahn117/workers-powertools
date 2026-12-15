# workers-powertools

Observability and reliability libraries for Cloudflare Workers: a request-scoped wide-event logger, business metrics, idempotency, and Hono middleware for each, published as `@workers-powertools/*`.

## Read first

- `VISION.md`: what this project is for and what it refuses to become. Test scope against its "aligns when" and "resisted when" lines.
- `docs/later.md`: the current slice (`Now:`) and parked work.

## Commands

- `pnpm check`: the full check. It builds the packages, generates the examples' types (`cf workers types`), then runs format check, lint, typecheck and tests for the packages and examples. Run it before calling work done.
- `pnpm size` and `pnpm check-exports` run after a build; CI runs both after `pnpm check`.
- Tests and type-aware lint resolve workspace packages through their `dist/`, so build first. `pnpm check` and `pnpm test` do.
- The examples are Workers built with the `cf` CLI: `cloudflare.config.ts` declares the Worker and its bindings, and `pnpm --filter hono-worker dev`, `build` or `deploy` run `cf dev`, `cf build` and `cf deploy`. Their tests run inside workerd with `@cloudflare/vitest-plugin`, which reads `cloudflare.config.ts`.

## Layout

- The root `vite.config.ts` holds format and lint settings. Each package's `vite.config.ts` holds its `pack` entries and `test` config. A new subpath export needs an entry there and in the package's `exports` map.
- Each example has `cloudflare.config.ts` (the Worker and its bindings), `vite.config.ts` (the Cloudflare Vite plugin, which `cf` builds with) and `vitest.config.ts` (`@cloudflare/vitest-plugin`). Generated files go to `.cloudflare/`, which is not committed.
- `skills/` holds agent skills published for other projects. Their code blocks are quoted from `examples/observability-skill`, and `pnpm check` fails when they drift from that code.

## Constraints

- Core packages (`logger`, `metrics`, `idempotency`) have zero runtime dependencies; any `dependencies` entry needs a written reason. `devDependencies` and `peerDependencies` are exempt.
- Framework adapters such as `hono` take the framework and the core packages as `peerDependencies`, never `dependencies`.
- Check a dependency's own tree before adding it; transitive bloat counts.
- Each package has a gzipped size budget, checked by `pnpm size` on each export plus the chunks it imports. Justify any change that grows a package by more than 10%. The logger's main entry also stays at or under 2 KB, which is why its `pack.minify` removes whitespace.

  | Package       | Budget |
  | ------------- | ------ |
  | `logger`      | 6 KB   |
  | `metrics`     | 4 KB   |
  | `idempotency` | 6 KB   |
  | `hono`        | 4 KB   |

- When a package changes, update its `README.md` and add a changeset (`pnpm changeset`).
- Use pnpm only.
- Node is `^22.23.0 || ^24.22.0 || ^26.12.0` (`engines` in the root `package.json`): the range `cf` supports, which is narrower than Vite+'s. Widen it only when `npm view cf engines` does.

## Toolchain

- Vite+ (`vp`) runs format, lint, typecheck, tests, and the library build (`vp pack`). Configuration lives in `vite.config.ts`; lint rules come from `@cloudflare/oxlint-config`.
- `cf` runs the examples' dev, build and deploy, and generates their types. It delegates builds to `vp` through `@cloudflare/vite-plugin`; Wrangler is not used.
- Upgrade `vite-plus` and `@cloudflare/oxlint-config` together; the preset's peer range names the `vite-plus` versions it supports.
- Upgrade `vite-plus` together with the `vite` and `vitest` catalog entries in `pnpm-workspace.yaml`, using the versions in its manifest (`npm view vite-plus@<version> dependencies`). The Cloudflare plugins take `vite` and `vitest` as peers, and the overrides keep them on the copies `vp` runs.
- If `cf dev`, `cf build` or the examples' tests break after a `vite-plus` upgrade, check which Vite and Vitest versions `@cloudflare/vite-plugin` and `@cloudflare/vitest-plugin` support first.
- Don't install `oxlint` or `oxfmt` directly. Vite+ ships its own copies, and a second copy crashes `vp`.

## Decisions

Before changing an area, read its entries in `docs/decisions.md`.

## Tickets

Tickets are GitHub issues on `jkahn117/workers-powertools`. Label each with one of the five triage roles: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human` or `wontfix`.
