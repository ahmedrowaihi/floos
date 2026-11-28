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
    options: { typeAware: true, typeCheck: true },
    // Not yet passing; each is being enabled with its fixes.
    rules: {
      "@nkzw/no-instanceof": "off",
      "no-promise-executor-return": "off",
      "quality/no-chained-type-assertions": "off",
      "quality/no-known-value-widening": "off",
      "quality/no-unknown-returns": "off",
      "quality/no-unsafe-dictionary-type": "off",
      "typescript/no-explicit-any": "off",
      "typescript/no-non-null-assertion": "off",
      "typescript/no-unsafe-assignment": "off",
      "typescript/no-unsafe-member-access": "off",
      "typescript/no-unsafe-return": "off",
      "typescript/no-unsafe-type-assertion": "off",
      "unicorn/consistent-function-scoping": "off",
    },
  },
  fmt: { printWidth: 120, ignorePatterns: ["dist/**", "pnpm-lock.yaml"] },
  test: { include: ["src/**/*.test.ts"] },
});
