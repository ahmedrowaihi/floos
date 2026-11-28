import { expect, it } from "vite-plus/test";
import { returnPage } from "./return-page.ts";

it("escapes posted fields so they can't break out of the script", () => {
  const html = returnPage({ TransactionId: "</script><script>alert(1)</script>", file: new File([], "card.png") });
  expect(html).not.toContain("</script><script>");
  expect(html).toContain(String.raw`\u003c/script>`);
  expect(html).not.toContain('"file"');
});
