import { describe, expect, it } from "vite-plus/test";
import type { ClientPayment } from "../core/payments.ts";
import { createCheckout, update, view } from "./index.ts";
import type { CheckoutState } from "./index.ts";

const base: ClientPayment = {
  id: "pay_1",
  step: 1,
  status: "requires_action",
  amount: 10_000,
  currency: "SAR",
};
function payment(changes: Partial<ClientPayment>): ClientPayment {
  return Object.assign({}, base, changes);
}

const collect = payment({ action: { type: "collect_card", gateway: "fake", data: { token: "t" } } });
const challenge = payment({
  step: 3,
  action: {
    type: "frame",
    visible: true,
    content: { url: "https://acs.example", fields: { JWT: "j" } },
    resume: "return",
  },
});

describe("update", () => {
  it("tracks what the hosted fields report and the detected brand", () => {
    const ready: CheckoutState = { status: "ready", payment: collect, fields: {} };
    const [focused] = update(ready, { type: "field", field: "number", change: { focused: true } });
    const [typed] = update(focused, { type: "field", field: "number", change: { empty: false, valid: true } });
    const [branded] = update(typed, { type: "brand", brand: "mada" });
    expect(branded.fields).toEqual({ number: { empty: false, valid: true, focused: true } });
    expect(branded.brand).toBe("mada");
    expect(update(branded, { type: "received", payment: collect })[0]).toMatchObject({ status: "loading", fields: {} });
  });

  it("mounts card fields, then collects and submits them for the current step", () => {
    const [loading, mount] = update({ status: "idle", fields: {} }, { type: "received", payment: collect });
    expect(loading.status).toBe("loading");
    expect(mount).toEqual([{ type: "mount", gateway: "fake", data: { token: "t" } }]);
    const [ready] = update(loading, { type: "mounted" });
    const [submitting, effects] = update(ready, { type: "pay" });
    expect([submitting.status, effects]).toEqual(["submitting", [{ type: "collect" }]]);
    expect(update(submitting, { type: "collected", data: { card: "tok" } })[1]).toEqual([
      { type: "submit", input: { step: 1, data: { card: "tok" } } },
    ]);
  });

  it("ignores pay unless the fields are ready", () => {
    const loading: CheckoutState = { status: "loading", fields: {}, payment: collect };
    expect(update(loading, { type: "pay" })).toEqual([loading, []]);
  });

  it("returns to the form when the card is invalid", () => {
    expect(
      update({ status: "submitting", fields: {}, payment: collect }, { type: "rejected", error: "Bad number" })[0],
    ).toEqual({
      status: "ready",
      payment: collect,
      error: "Bad number",
      fields: {},
    });
  });

  it("shows the challenge, then submits what the bank returned", () => {
    const [shown, render] = update(
      { status: "submitting", fields: {}, payment: collect },
      { type: "received", payment: challenge },
    );
    expect(shown.status).toBe("challenge");
    expect(render).toEqual([{ type: "frame", action: challenge.action }]);
    expect(update(shown, { type: "resumed", data: { TransactionId: "t1" } })).toEqual([
      { status: "authenticating", fields: {}, payment: challenge },
      [{ type: "clear" }, { type: "submit", input: { step: 3, data: { TransactionId: "t1" } } }],
    ]);
  });

  it("ignores a late frame message once the payment moved on", () => {
    const done: CheckoutState = { status: "succeeded", fields: {}, payment: payment({ status: "captured" }) };
    expect(update(done, { type: "resumed", data: {} })).toEqual([done, []]);
  });

  it("keeps asking the server while the bank decides", () => {
    expect(
      update(
        { status: "authenticating", fields: {} },
        { type: "received", payment: payment({ status: "processing" }) },
      )[1],
    ).toEqual([{ type: "clear" }, { type: "refresh" }]);
  });

  it("finishes on success or decline", () => {
    expect(
      update({ status: "idle", fields: {} }, { type: "received", payment: payment({ status: "authorized" }) })[0]
        .status,
    ).toBe("succeeded");
    expect(
      update(
        { status: "idle", fields: {} },
        { type: "received", payment: payment({ status: "failed", failure: { code: "declined" } }) },
      )[0],
    ).toMatchObject({ status: "failed", fields: {}, error: "declined" });
  });
});

describe("createCheckout", () => {
  it("runs the effects through a hidden frame to success", async () => {
    const hidden = payment({
      step: 2,
      action: { type: "frame", visible: false, content: { html: "<p>" }, resume: "now" },
    });
    const responses = [hidden, payment({ status: "captured" })];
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
    expect(checkout.getSnapshot()).toMatchObject({ status: "succeeded", fields: {} });
  });

  it("fails instead of mounting card fields for another gateway", async () => {
    const checkout = createCheckout({
      driver: { gateway: "mpgs", mount: async () => {}, collect: async () => ({}) },
      submit: async () => base,
      refresh: async () => base,
      frames: { render: () => {}, clear: () => {} },
    });
    checkout.start(collect);
    await settled();
    expect(checkout.getSnapshot()).toMatchObject({ status: "failed", error: expect.stringContaining("mpgs") });
  });
});

function settled(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

describe("view", () => {
  const ready: CheckoutState = { status: "ready", payment: collect, fields: {} };

  it("allows paying once the fields are mounted and none reports an error", () => {
    expect(view(ready)).toMatchObject({ canPay: true, busy: false, done: false });
    const invalid: CheckoutState = {
      status: "ready",
      payment: collect,
      fields: { number: { empty: false, valid: false, focused: false, error: "invalid_value" } },
    };
    expect(view(invalid).canPay).toBe(false);
  });

  it("is busy while the bank decides and done once it has", () => {
    expect(view({ payment: collect, fields: {}, status: "authenticating" })).toMatchObject({
      canPay: false,
      busy: true,
    });
    expect(view({ payment: collect, fields: {}, status: "challenge" })).toMatchObject({ busy: false, challenge: true });
    expect(view({ payment: collect, fields: {}, status: "failed", error: "declined" })).toMatchObject({
      done: true,
      error: "declined",
    });
  });
});
