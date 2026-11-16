import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const pkgEntry = (name: string) =>
  fileURLToPath(new URL(`packages/${name}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@attackgraph/shared": pkgEntry("shared"),
      "@attackgraph/core": pkgEntry("core"),
      "@attackgraph/layout/theme": fileURLToPath(
        new URL("packages/layout/src/theme.ts", import.meta.url),
      ),
      "@attackgraph/layout": pkgEntry("layout"),
      "@attackgraph/reports": pkgEntry("reports"),
      "@attackgraph/sandbox": pkgEntry("sandbox"),
      "@attackgraph/agent": pkgEntry("agent"),
      "@attackgraph/server": pkgEntry("server"),
      "@attackgraph/ui": pkgEntry("ui"),
      "@attackgraph/cli": pkgEntry("cli"),
    },
  },
  test: {
    include: ["packages/*/src/**/*.test.{ts,tsx}"],
    environment: "node",
    testTimeout: 10_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      include: ["packages/*/src/**"],
    },
  },
});
