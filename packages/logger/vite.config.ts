import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: ["src/index.ts", "src/redact.ts"],
    format: "esm",
    platform: "neutral",
    target: "es2022",
    dts: true,
    sourcemap: true,
    outputOptions: { comments: { jsdoc: false } },
    // Whitespace-only minification keeps the main entry within its 2 KB gzipped target;
    // identifiers stay readable and the source map points back to src/.
    minify: { compress: false, mangle: false, codegen: { removeWhitespace: true } },
  },
  test: {
    include: ["tests/unit/**/*.test.ts"],
    environment: "node",
  },
});
