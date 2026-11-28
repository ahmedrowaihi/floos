import { describe, expect, it } from "vite-plus/test";
import { fakeGateway, memoryStore } from "../testing/index.ts";
import { FloosError } from "./errors.ts";
import { createPayments, toClient } from "./payments.ts";
import type { Payments } from "./payments.ts";
import type { JsonObject, RequestContext } from "./types.ts";

async function step(payments: Payments, id: string, data: JsonObject = {}, context?: RequestContext) {
  return payments.advance(id, { step: (await payments.get(id)).version, data }, context);
}

function setup(gateway = fakeGateway()) {
  const store = memoryStore();
  return { gateway, store, payments: createPayments({ gateway, store }) };
}

const order = { orderId: "order-1", amount: 10_000, currency: "sar" };
const manualOrder = { orderId: "order-1", amount: 10_000, currency: "sar", capture: "manual" as const };

describe("createPayments", () => {
  it("creates a payment that asks the browser for a card", async () => {
    const { payments } = setup();
    const payment = await payments.create(order);
    expect(payment).toMatchObject({ status: "requires_action", currency: "SAR", version: 1 });
    expect(toClient(payment)).toEqual({
      id: payment.id,
      step: 1,
      status: "requires_action",
      amount: 10_000,
      currency: "SAR",
      action: { type: "collect_card", gateway: "fake", data: {} },
      failure: undefined,
    });
  });

  it("captures on approval and records a decline", async () => {
    const { payments } = setup();
    const approved = await step(payments, (await payments.create(order)).id, {});
    expect(approved).toMatchObject({
      status: "captured",
      capturedAmount: 10_000,
      action: undefined,
    });
    const declined = await step(payments, (await payments.create(order)).id, { decline: true });
    expect(declined).toMatchObject({ status: "failed", failure: { code: "declined" } });
  });

  it("charges once when the same step is sent twice at the same time", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gateway = fakeGateway({
      advance: async () => {
        await gate;
        return { status: "captured" };
      },
    });
    const { payments } = setup(gateway);
    const { id } = await payments.create(order);
    const results = Promise.allSettled([step(payments, id, {}), step(payments, id, {})]);
    release();
    const [first, second] = await results;
    expect(first.status).toBe("fulfilled");
    expect(second).toMatchObject({
      status: "rejected",
      reason: { code: expect.stringMatching(/conflict|invalid_state/) },
    });
    expect(gateway.calls.filter((call) => call === "advance")).toHaveLength(1);
  });

  it("rejects a step the browser already sent once the payment moved on", async () => {
    const gateway = fakeGateway({
      advance: () => ({
        status: "requires_action",
        action: { type: "frame", visible: true, content: { html: "<p>" }, resume: "return" },
      }),
    });
    const { payments } = setup(gateway);
    const created = await payments.create(order);
    await payments.advance(created.id, { step: created.version });
    await expect(payments.advance(created.id, { step: created.version })).rejects.toMatchObject({ code: "conflict" });
    expect(gateway.calls.filter((call) => call === "advance")).toHaveLength(1);
  });

  it("rejects steps that don't fit the current status", async () => {
    const { payments } = setup();
    const { id } = await payments.create(order);
    await step(payments, id, {});
    await expect(step(payments, id, {})).rejects.toMatchObject({ code: "invalid_state" });
    await expect(payments.void(id)).rejects.toMatchObject({ code: "invalid_state" });
    await expect(payments.get("missing")).rejects.toBeInstanceOf(FloosError);
  });

  it("captures part of an authorization, then refunds in parts", async () => {
    const { payments } = setup();
    const { id } = await payments.create(manualOrder);
    expect(await step(payments, id, {})).toMatchObject({ status: "authorized" });
    await expect(payments.capture(id, 20_000)).rejects.toMatchObject({ code: "invalid_input" });
    expect(await payments.capture(id, 8000)).toMatchObject({
      status: "captured",
      capturedAmount: 8000,
    });
    expect(await payments.refund(id, 3000)).toMatchObject({
      status: "partially_refunded",
      refundedAmount: 3000,
    });
    await expect(payments.refund(id, 6000)).rejects.toMatchObject({ code: "invalid_input" });
    expect(await payments.refund(id)).toMatchObject({ status: "refunded", refundedAmount: 8000 });
  });

  it("records a full capture when the gateway doesn't send an amount", async () => {
    const { payments } = setup(fakeGateway({ advance: () => ({ status: "captured" }) }));
    const { id } = await payments.create(order);
    expect(await step(payments, id)).toMatchObject({ status: "captured", capturedAmount: 10_000 });
    expect(await payments.refund(id)).toMatchObject({ status: "refunded", refundedAmount: 10_000 });
  });

  it("won't sync over a gateway call that is still running", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { payments } = setup(fakeGateway({ advance: async () => (await gate, { status: "captured" }) }));
    const { id } = await payments.create(order);
    const advancing = step(payments, id);
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    await expect(payments.sync(id)).rejects.toMatchObject({ code: "conflict" });
    release();
    expect(await advancing).toMatchObject({ status: "captured", pending: undefined });
  });

  it("lets the checkout poll once the gateway answered that it's still processing", async () => {
    const { payments } = setup(fakeGateway({ advance: () => ({ status: "processing" }) }));
    const { id } = await payments.create(order);
    expect(await step(payments, id)).toMatchObject({ status: "processing", pending: undefined });
    expect(await payments.sync(id)).toMatchObject({ status: "captured" });
  });

  it("guards a retried capture even when the previous attempt failed", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let attempts = 0;
    const gateway = Object.assign(fakeGateway(), {
      async capture() {
        attempts += 1;
        if (attempts === 1) {
          return { ok: false, failure: { code: "system_error" } };
        }
        await gate;
        return { ok: true };
      },
    });
    const { payments } = setup(gateway);
    const { id } = await payments.create(manualOrder);
    await step(payments, id);
    expect(await payments.capture(id)).toMatchObject({ status: "authorized", failure: { code: "system_error" } });
    const capturing = payments.capture(id);
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    await expect(payments.sync(id)).rejects.toMatchObject({ code: "conflict" });
    release();
    expect(await capturing).toMatchObject({ status: "captured", failure: undefined });
  });

  it("voids an authorization", async () => {
    const { payments } = setup();
    const { id } = await payments.create(manualOrder);
    await step(payments, id, {});
    expect(await payments.void(id)).toMatchObject({ status: "voided" });
  });

  it("keeps the status when the gateway rejects a refund", async () => {
    const { payments } = setup(
      fakeGateway({
        outcome: (op) => {
          if (op === "refund") {
            return { ok: false, failure: { code: "refund_limit" } };
          }
          return { ok: true };
        },
      }),
    );
    const { id } = await payments.create(order);
    await step(payments, id, {});
    expect(await payments.refund(id)).toMatchObject({
      status: "captured",
      refundedAmount: 0,
      failure: { code: "refund_limit" },
    });
  });

  it("leaves a payment processing when the gateway is unreachable, and sync recovers it", async () => {
    const gateway = fakeGateway({
      advance: () => {
        throw new Error("socket hang up");
      },
    });
    const { payments } = setup(gateway);
    const { id } = await payments.create(order);
    await expect(step(payments, id, {})).rejects.toMatchObject({ code: "gateway_error" });
    expect(await payments.get(id)).toMatchObject({
      status: "processing",
      failure: { code: "gateway_unreachable" },
    });
    expect(await payments.sync(id)).toMatchObject({ status: "captured" });
  });
});
