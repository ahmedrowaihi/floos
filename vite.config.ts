import cloudflare from "@cloudflare/oxlint-config/vite-plus";
import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: {
      index: "src/index.ts",
      checkout: "src/checkout/index.ts",
      cybersource: "src/cybersource/index.ts",
      "cybersource/browser": "src/cybersource/browser.ts",
      mpgs: "src/mpgs/index.ts",
      "mpgs/browser": "src/mpgs/browser.ts",
      testing: "src/testing/index.ts",
    },
    platform: "neutral",
    dts: true,
    publint: true,
    attw: { profile: "esm-only" },
  },
  lint: {
    extends: [cloudflare],
    env: cloudflare.env,
    ignorePatterns: [...cloudflare.ignorePatterns, "scripts/**", "examples/**", "e2e/**", "playwright.config.ts"],
    rules: { "no-ternary": "error" },
    options: { typeAware: true, typeCheck: true },
  },
  fmt: { printWidth: 120, ignorePatterns: ["dist/**", "pnpm-lock.yaml"] },
  test: { include: ["src/**/*.test.ts"] },
});
