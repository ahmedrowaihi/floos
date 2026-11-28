import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.PORT ?? 5173);

export default defineConfig({
  testDir: "e2e",
  timeout: 120_000,
  use: {
    baseURL: process.env.PUBLIC_URL ?? `http://localhost:${port}`,
    trace: "retain-on-failure",
    video: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: devices["Desktop Chrome"] }],
  webServer: process.env.MPGS_TEST_MERCHANT_ID
    ? {
        command: "pnpm build && node examples/mpgs-demo/server.ts",
        port,
        reuseExistingServer: !process.env.CI,
        stdout: "pipe",
      }
    : undefined,
});
