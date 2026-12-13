import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The A/B harness: `BENCH_ROOT=<tree> npx vitest run --config bench/vitest.config.ts`.
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("../", import.meta.url)) } },
  test: { include: ["bench/**/*.bench.ts"], environment: "node", testTimeout: 120_000 },
});
