import { expect, test } from "@playwright/test";

test.skip(
  !process.env.MPGS_TEST_MERCHANT_ID,
  "needs MPGS_TEST_BASE_URL, MPGS_TEST_MERCHANT_ID and MPGS_TEST_API_PASSWORD",
);

const card = {
  "card-number": "5123450000000008",
  "expiry-month": "01",
  "expiry-year": "39",
  "security-code": "100",
  "cardholder-name": "HUMAN BEING",
};

test("pays through the MPGS test gateway with a 3-D Secure challenge", async ({ page }) => {
  page.on("console", (message) => console.log(`browser: ${message.text()}`));
  await page.goto("/");
  const status = page.locator("#status");
  await expect(status).toHaveAttribute("data-status", "ready", { timeout: 30_000 });

  for (const [field, value] of Object.entries(card)) {
    await page.frameLocator(`iframe[id="#${field}"]`).getByRole("textbox").fill(value);
  }
  await page.locator("#pay").click();

  await expect(status).toHaveAttribute("data-status", "challenge", { timeout: 30_000 });
  const acs = page.frameLocator("#three-ds iframe").frameLocator("#challengeFrame");
  await acs.getByText(/ACS Emulator/i).waitFor({ timeout: 30_000 });
  await acs.locator("#acssubmit").click();

  await expect(status).toHaveAttribute("data-status", "succeeded", { timeout: 60_000 });
});
