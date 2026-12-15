/**
 * check-size.mjs
 *
 * Measures what each package actually ships to a consumer's bundle and fails
 * if any package exceeds its gzipped budget.
 *
 * For every JavaScript file named in a package's `exports` map, the script
 * follows the relative imports in the build output (static, side-effect and
 * dynamic) and gzips the entry together with every chunk it reaches. Bare
 * specifiers (workspace packages such as `@workers-powertools/logger`, and
 * peers such as `hono`) are treated as external and not counted. Source map
 * comments are stripped because a consumer's bundler drops them.
 *
 * The package budget applies to the root (`.`) export and to every subpath
 * export on its own.
 *
 * Usage (after `pnpm build`):
 *   node scripts/check-size.mjs
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";

const ROOT = resolve(import.meta.dirname, "..");

/** Budgets in bytes, gzipped. Keep in sync with the table in AGENTS.md. */
const SIZE_BUDGETS = [
  { packageDir: "packages/commons", budgetBytes: 2 * 1024 },
  { packageDir: "packages/logger", budgetBytes: 6 * 1024 },
  { packageDir: "packages/metrics", budgetBytes: 4 * 1024 },
  { packageDir: "packages/idempotency", budgetBytes: 6 * 1024 },
  { packageDir: "packages/hono", budgetBytes: 4 * 1024 },
];

/** Matches `from "./x.js"`, `import "./x.js"` and `import("./x.js")`. */
const RELATIVE_IMPORT = /(?:\bfrom|\bimport)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g;
const SOURCE_MAP_COMMENT = /^\/\/# sourceMappingURL=.*$/gm;

function formatBytes(bytes) {
  if (bytes < 1024) {
    return `${bytes} B`;
  }

  return `${(bytes / 1024).toFixed(1)} KB`;
}

/**
 * Picks the JavaScript file for one export condition map, preferring
 * `import`, then `default`. Returns undefined for type-only exports.
 */
function resolveJavaScriptTarget(target) {
  if (typeof target === "string") {
    return target.endsWith(".js") || target.endsWith(".mjs") ? target : undefined;
  }

  if (target && typeof target === "object") {
    return resolveJavaScriptTarget(target.import ?? target.default);
  }

  return undefined;
}

/** Returns the entry file and every relative chunk it reaches, in import order. */
function collectModuleGraph(entryPath) {
  const visited = new Set();
  const pending = [entryPath];

  while (pending.length > 0) {
    const filePath = pending.shift();

    if (visited.has(filePath)) {
      continue;
    }

    if (!existsSync(filePath)) {
      throw new Error(`Missing build output: ${relative(ROOT, filePath)}. Run \`pnpm build\` first.`);
    }

    visited.add(filePath);
    const source = readFileSync(filePath, "utf8");

    for (const match of source.matchAll(RELATIVE_IMPORT)) {
      pending.push(resolve(dirname(filePath), match[1]));
    }
  }

  return [...visited];
}

/** Gzipped size of the files concatenated, as a bundler would inline them. */
function measureGraph(filePaths) {
  const combined = filePaths
    .map((filePath) => readFileSync(filePath, "utf8").replaceAll(SOURCE_MAP_COMMENT, ""))
    .join("\n");
  return gzipSync(combined).byteLength;
}

const results = [];

for (const { packageDir, budgetBytes } of SIZE_BUDGETS) {
  const packageRoot = join(ROOT, packageDir);
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  const exportsMap = typeof manifest.exports === "string" ? { ".": manifest.exports } : (manifest.exports ?? {});

  for (const [subpath, target] of Object.entries(exportsMap)) {
    const javaScriptTarget = resolveJavaScriptTarget(target);

    if (!javaScriptTarget) {
      continue;
    }

    const graph = collectModuleGraph(join(packageRoot, javaScriptTarget));
    const gzippedSize = measureGraph(graph);

    results.push({
      label: subpath === "." ? manifest.name : `${manifest.name}${subpath.slice(1)}`,
      files: graph.length,
      gzippedSize,
      budgetBytes,
      withinBudget: gzippedSize <= budgetBytes,
    });
  }
}

console.log("Package size report (gzipped; each export with the chunks it imports):");

for (const result of results) {
  const status = result.withinBudget ? "PASS" : "FAIL";
  const fileCount = result.files === 1 ? "1 file" : `${result.files} files`;
  console.log(
    `${status} ${result.label}: ${formatBytes(result.gzippedSize)} / ${formatBytes(result.budgetBytes)} (${result.gzippedSize} B, ${fileCount})`,
  );
}

const failures = results.filter((result) => !result.withinBudget);

if (failures.length > 0) {
  console.error("\nBundle size budget exceeded:");
  for (const failure of failures) {
    console.error(
      `- ${failure.label}: ${formatBytes(failure.gzippedSize)} exceeds ${formatBytes(failure.budgetBytes)}`,
    );
  }
  process.exit(1);
}
