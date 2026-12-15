import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/redact.ts"],
  format: ["esm"],
  dts: true,
  clean: true,
  sourcemap: true,
  // Keeps the main entry within its 2 KB gzipped target; identifiers stay
  // readable and the source map points back to src/.
  minifyWhitespace: true,
});
