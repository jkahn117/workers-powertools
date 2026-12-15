import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
  // Runs the tests inside workerd with the Worker and bindings from cloudflare.config.ts.
  plugins: [cloudflareTest({ config: true })],
  test: {
    include: ["test/**/*.spec.ts"],
  },
});
