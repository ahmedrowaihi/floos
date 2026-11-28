import { defineConfig, devices } from "@playwright/test";
import type { PlaywrightTestConfig } from "@playwright/test";

const port = Number(process.env.PORT ?? 5173);

const config: PlaywrightTestConfig = {
  testDir: "e2e",
  timeout: 120_000,
  use: {
    baseURL: process.env.PUBLIC_URL ?? `http://localhost:${port}`,
    trace: "retain-on-failure",
    video: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: devices["Desktop Chrome"] }],
};

if (process.env.MPGS_TEST_MERCHANT_ID) {
  config.webServer = {
    command: "pnpm build && node examples/mpgs-demo/server.ts",
    port,
    reuseExistingServer: !process.env.CI,
    stdout: "pipe",
  };
}

export default defineConfig(config);
