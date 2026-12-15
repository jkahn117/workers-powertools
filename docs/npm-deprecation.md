# Deprecating packages on npm

A manual step for Josh. It needs an npm login with publish rights on the `@workers-powertools` scope.

## Now: the four removed packages

```bash
npm login
for p in tracer agents astro tanstack-start; do
  npm deprecate "@workers-powertools/$p" "No longer maintained. See https://github.com/jkahn117/workers-powertools#removed-packages for replacements."
done
```

- With no version range, the message applies to every published version.
- Add `--dry-run` to check first, and `--otp <code>` if the account uses two-factor authentication.

## After 1.0 ships: old logger and Hono versions

```bash
for p in logger hono; do
  npm deprecate "@workers-powertools/$p@<1.0.0" "Superseded by 1.0, which fixes cross-request state leaks. See the changelog before upgrading."
done
```

## Check and undo

- Check: `npm view @workers-powertools/tracer deprecated` prints the message.
- Undo: run `npm deprecate` again with an empty message (`""`). This is npm's documented behaviour but was not tested for this repo.
