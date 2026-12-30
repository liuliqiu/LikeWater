import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const pkg = (name: string) =>
  fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@likewater/core": pkg("core"),
      "@likewater/agents": pkg("agents"),
      "@likewater/models": pkg("models"),
      "@likewater/harness": pkg("harness"),
      "@likewater/meta": pkg("meta"),
      "@likewater/eval": pkg("eval"),
      "@likewater/cli": pkg("cli"),
    },
  },
  test: {
    environment: "node",
    testTimeout: 30000,
    hookTimeout: 30000,
    setupFiles: [fileURLToPath(new URL("./tests/setup-env.ts", import.meta.url))],
    include: ["test/**/*.test.ts", "packages/*/test/**/*.test.ts"],
  },
});
