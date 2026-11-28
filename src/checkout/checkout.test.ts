import { describe, expect, it } from "vite-plus/test";
import type { ClientPayment } from "../core/payments.ts";
import { createCheckout } from "./index.ts";
import type { CardDriver, FrameHost } from "./index.ts";

const base: ClientPayment = {
  id: "pay_1",
  status: "requires_action",
  amount: 10_000,
  currency: "SAR",
};
const collect: ClientPayment = {
  ...base,
  action: { type: "collect_card", gateway: "fake", data: { token: "t" } },
};

function setup(responses: ClientPayment[], driver: Partial<CardDriver> = {}) {
  const mounted: Record<string, string>[] = [];
  const inputs: Record<string, unknown>[] = [];
  const rendered: string[] = [];
  const frames: FrameHost = {
    render: (a) => rendered.push(a.visible ? "challenge" : "hidden"),
    clear: () => rendered.push("clear"),
  };
  const checkout = createCheckout({
    driver: {
      gateway: "fake",
      mount: async (data) => void mounted.push(data),
      collect: async () => ({ card: "tok" }),
      ...driver,
    },
    submit: async (input) => {
      inputs.push(input);
      return responses.shift()!;
    },
    frames,
  });
  const statuses: string[] = [];
  checkout.subscribe(() => statuses.push(checkout.getSnapshot().status));
  return { checkout, mounted, inputs, rendered, statuses };
}

describe("createCheckout", () => {
  it("mounts card fields, then pays through a hidden frame", async () => {
    const hidden: ClientPayment = {
      ...base,
      action: { type: "frame", visible: false, content: { html: "<p>" }, resume: "now" },
    };
    const { checkout, mounted, inputs, rendered, statuses } = setup([
      hidden,
      { ...base, status: "captured" },
    ]);
    await checkout.start(collect);
    expect(mounted).toEqual([{ token: "t" }]);
    expect(checkout.getSnapshot().status).toBe("ready");
    await checkout.pay();
    expect(inputs).toEqual([{ card: "tok", browser: {} }, {}]);
    expect(rendered).toEqual(["hidden", "clear"]);
    expect(checkout.getSnapshot()).toMatchObject({
      status: "succeeded",
      payment: { status: "captured" },
    });
    expect(statuses).toContain("submitting");
  });

  it("keeps the form ready when the card fields are invalid", async () => {
    const { checkout, inputs } = setup([], {
      collect: async () => {
        throw new Error("Card number is invalid");
      },
    });
    await checkout.start(collect);
    await checkout.pay();
    expect(checkout.getSnapshot()).toMatchObject({
      status: "ready",
      error: "Card number is invalid",
    });
    expect(inputs).toEqual([]);
  });

  it("shows the decline reason", async () => {
    const { checkout } = setup([
      { ...base, status: "failed", failure: { code: "insufficient_funds" } },
    ]);
    await checkout.start(collect);
    await checkout.pay();
    expect(checkout.getSnapshot()).toMatchObject({ status: "failed", error: "insufficient_funds" });
  });

  it("resumes a finished payment after a reload", async () => {
    const { checkout } = setup([]);
    await checkout.start({ ...base, status: "authorized" });
    expect(checkout.getSnapshot().status).toBe("succeeded");
  });
});
