import { defineConfig, devices } from "@playwright/test";

/** UI-8: end-to-end and accessibility checks against a seeded local service. */
export default defineConfig({
  testDir: "./packages/ui/e2e",
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI === undefined ? 0 : 1,
  workers: 1,
  reporter: [["list"], ["html", { open: "never" }]],
  timeout: 30_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: "http://127.0.0.1:5173",
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      command: "node packages/ui/e2e/start-api.mjs",
      url: "http://127.0.0.1:18787/api/health",
      env: { ATTACKGRAPH_E2E_PORT: "18787" },
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      command: "pnpm --filter @attackgraph/ui dev --host 127.0.0.1 --port 5173",
      url: "http://127.0.0.1:5173",
      env: { ATTACKGRAPH_API_URL: "http://127.0.0.1:18787" },
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
