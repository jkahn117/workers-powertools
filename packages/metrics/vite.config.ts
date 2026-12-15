import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: ["src/index.ts", "src/pipelines.ts", "src/analyticsEngine.ts"],
    format: "esm",
    platform: "neutral",
    target: "es2022",
    dts: true,
    sourcemap: true,
    outputOptions: { comments: { jsdoc: false } },
    // Whitespace-only minification, as in the logger: identifiers stay readable and the
    // source map points back to src/.
    minify: { compress: false, mangle: false, codegen: { removeWhitespace: true } },
  },
  test: {
    include: ["tests/unit/**/*.test.ts"],
    environment: "node",
  },
});
