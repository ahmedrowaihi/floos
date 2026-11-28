import { describe, expect, it } from "vite-plus/test";
import type { ClientPayment } from "../core/payments.ts";
import { createCheckout, update } from "./index.ts";
import type { CheckoutState } from "./index.ts";

const base: ClientPayment = {
  id: "pay_1",
  step: 1,
  status: "requires_action",
  amount: 10_000,
  currency: "SAR",
};
const collect: ClientPayment = {
  ...base,
  action: { type: "collect_card", gateway: "fake", data: { token: "t" } },
};
const challenge: ClientPayment = {
  ...base,
  step: 3,
  action: {
    type: "frame",
    visible: true,
    content: { url: "https://acs.example", fields: { JWT: "j" } },
    resume: "return",
  },
};

describe("update", () => {
  it("mounts card fields, then collects and submits them for the current step", () => {
    const [loading, mount] = update({ status: "idle" }, { type: "received", payment: collect });
    expect(loading.status).toBe("loading");
    expect(mount).toEqual([{ type: "mount", data: { token: "t" } }]);
    const [ready] = update(loading, { type: "mounted" });
    const [submitting, effects] = update(ready, { type: "pay" });
    expect([submitting.status, effects]).toEqual(["submitting", [{ type: "collect" }]]);
    expect(update(submitting, { type: "collected", data: { card: "tok" } })[1]).toEqual([
      { type: "submit", input: { step: 1, data: { card: "tok" } } },
    ]);
  });

  it("ignores pay unless the fields are ready", () => {
    const loading: CheckoutState = { status: "loading", payment: collect };
    expect(update(loading, { type: "pay" })).toEqual([loading, []]);
  });

  it("returns to the form when the card is invalid", () => {
    expect(update({ status: "submitting", payment: collect }, { type: "rejected", error: "Bad number" })[0]).toEqual({
      status: "ready",
      payment: collect,
      error: "Bad number",
    });
  });

  it("shows the challenge, then submits what the bank returned", () => {
    const [shown, render] = update(
      { status: "submitting", payment: collect },
      { type: "received", payment: challenge },
    );
    expect(shown.status).toBe("challenge");
    expect(render).toEqual([{ type: "frame", action: challenge.action }]);
    expect(update(shown, { type: "resumed", data: { TransactionId: "t1" } })).toEqual([
      { status: "authenticating", payment: challenge },
      [{ type: "clear" }, { type: "submit", input: { step: 3, data: { TransactionId: "t1" } } }],
    ]);
  });

  it("ignores a late frame message once the payment moved on", () => {
    const done: CheckoutState = { status: "succeeded", payment: { ...base, status: "captured" } };
    expect(update(done, { type: "resumed", data: {} })).toEqual([done, []]);
  });

  it("keeps asking the server while the bank decides", () => {
    expect(
      update({ status: "authenticating" }, { type: "received", payment: { ...base, status: "processing" } })[1],
    ).toEqual([{ type: "clear" }, { type: "refresh" }]);
  });

  it("finishes on success or decline", () => {
    expect(update({ status: "idle" }, { type: "received", payment: { ...base, status: "authorized" } })[0].status).toBe(
      "succeeded",
    );
    expect(
      update(
        { status: "idle" },
        { type: "received", payment: { ...base, status: "failed", failure: { code: "declined" } } },
      )[0],
    ).toMatchObject({ status: "failed", error: "declined" });
  });
});

describe("createCheckout", () => {
  it("runs the effects through a hidden frame to success", async () => {
    const hidden: ClientPayment = {
      ...base,
      step: 2,
      action: { type: "frame", visible: false, content: { html: "<p>" }, resume: "now" },
    };
    const responses = [hidden, { ...base, status: "captured" as const }];
    const inputs: Array<unknown> = [];
    const frames: Array<string> = [];
    const checkout = createCheckout({
      driver: { gateway: "fake", mount: async () => {}, collect: async () => ({ card: "tok" }) },
      submit: async (input) => (inputs.push(input), responses.shift()!),
      refresh: async () => base,
      frames: { render: () => void frames.push("render"), clear: () => void frames.push("clear") },
    });

    checkout.start(collect);
    await settled();
    expect(checkout.getSnapshot().status).toBe("ready");
    checkout.pay();
    await settled();
    expect(inputs).toEqual([
      { step: 1, data: { card: "tok", browser: {} } },
      { step: 2, data: {} },
    ]);
    expect(frames).toEqual(["render", "clear", "clear"]);
    expect(checkout.getSnapshot()).toMatchObject({ status: "succeeded" });
  });
});

function settled(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}
