import { describe, expect, it } from "vite-plus/test";
import { createPayments } from "../core/payments.ts";
import { memoryStore, mockFetch } from "../testing/index.ts";
import type { Route } from "../testing/index.ts";
import { mpgs, parseMpgsWebhook } from "./index.ts";
import type { Payments } from "../core/payments.ts";
import type { JsonObject, RequestContext } from "../core/types.ts";

async function step(payments: Payments, id: string, data: JsonObject = {}, context?: RequestContext) {
  return payments.advance(id, { step: (await payments.get(id)).version, data }, context);
}

const base = "/api/rest/version/100/merchant/TEST123";
const id = "pay_1";
const order = { id, amount: 100, currency: "SAR" };

function setup(transactions: Route) {
  const fetch = mockFetch((req) => {
    if (req.method === "POST" && req.path === `${base}/session`) {
      return { status: 201, body: { session: { id: "SESSION1" } } };
    }
    if (req.method === "PUT" && req.path === `${base}/session/SESSION1`) {
      return { body: { session: { id: "SESSION1" } } };
    }
    return transactions(req);
  });
  const gateway = mpgs({
    merchantId: "TEST123",
    password: "secret",
    baseUrl: "https://test-gateway.mastercard.com",
    returnUrl: "https://shop.example/pay/return",
    fetch,
  });
  const payments = createPayments({ gateway, store: memoryStore(), createId: () => id });
  return { fetch, payments };
}

const tx = (name: string) => `${base}/order/${id}/transaction/${name}`;
const available = {
  result: "SUCCESS",
  response: { gatewayRecommendation: "PROCEED" },
  transaction: { authenticationStatus: "AUTHENTICATION_AVAILABLE" },
};
const approved = { result: "SUCCESS", response: { gatewayCode: "APPROVED" }, order };
const frictionless: Route = (req) => {
  if (req.path === tx("auth-1") && req.body.apiOperation === "INITIATE_AUTHENTICATION") {
    return { body: available };
  }
  if (req.path === tx("auth-1") && req.body.apiOperation === "AUTHENTICATE_PAYER") {
    return {
      body: {
        result: "SUCCESS",
        response: { gatewayRecommendation: "PROCEED" },
        transaction: { authenticationStatus: "AUTHENTICATION_SUCCESSFUL" },
      },
    };
  }
  if (req.path === tx("pay-1")) {
    return { body: approved };
  }
  return undefined;
};

describe("mpgs", () => {
  it("opens a session for the order and returns the card-field script", async () => {
    const { fetch, payments } = setup(() => undefined);
    const payment = await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR" });
    expect(payment.action).toEqual({
      type: "collect_card",
      gateway: "mpgs",
      data: {
        sessionId: "SESSION1",
        scriptUrl: "https://test-gateway.mastercard.com/form/version/100/merchant/TEST123/session.js",
      },
    });
    expect(fetch.requests[0]!.headers.authorization).toBe(`Basic ${btoa("merchant.TEST123:secret")}`);
    expect(fetch.requests[1]!.body).toEqual({ order: { amount: "100.00", currency: "SAR", id } });
  });

  it("pays after frictionless 3-D Secure", async () => {
    const { fetch, payments } = setup(frictionless);
    await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR" });
    const payment = await step(payments, id, { browser: { screenWidth: 1280 } }, { ipAddress: "1.2.3.4" });
    expect(payment).toMatchObject({ status: "captured", capturedAmount: 10_000 });
    const pay = fetch.requests.find((r) => r.path === tx("pay-1"))!;
    expect(pay.body).toMatchObject({
      apiOperation: "PAY",
      authentication: { transactionId: "auth-1" },
      order: { amount: "100.00", currency: "SAR" },
      session: { id: "SESSION1" },
    });
    expect(payment.exchanges.map((e) => e.operation)).toEqual([
      "create_session",
      "update_session",
      "initiate_authentication",
      "authenticate_payer",
      "pay",
    ]);
  });

  it("runs the 3DS method and challenge frames, then verifies the result before paying", async () => {
    const { payments } = setup((req) => {
      if (req.method === "PUT" && req.body.apiOperation === "INITIATE_AUTHENTICATION") {
        return {
          body: { ...available, authentication: { redirect: { html: "<form id=method></form>" } } },
        };
      }
      if (req.method === "PUT" && req.body.apiOperation === "AUTHENTICATE_PAYER") {
        return {
          body: {
            result: "PENDING",
            response: { gatewayRecommendation: "PROCEED" },
            transaction: { authenticationStatus: "AUTHENTICATION_PENDING" },
            authentication: { redirect: { html: "<form id=challenge></form>" } },
          },
        };
      }
      if (req.method === "GET" && req.path === tx("auth-1")) {
        return {
          body: { order, transaction: { authenticationStatus: "AUTHENTICATION_SUCCESSFUL" } },
        };
      }
      return frictionless(req);
    });
    await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR" });
    const method = await step(payments, id, {});
    expect(method.action).toEqual({
      type: "frame",
      visible: false,
      content: { html: "<form id=method></form>" },
      resume: "now",
    });
    const challenge = await step(payments, id, {});
    expect(challenge.action).toMatchObject({ type: "frame", visible: true, resume: "return" });
    expect(await step(payments, id, { anything: "ignored" })).toMatchObject({
      status: "captured",
    });
  });

  it("fails when the gateway answers for a different amount", async () => {
    const { payments } = setup((req) =>
      req.path === tx("pay-1") ? { body: { ...approved, order: { ...order, amount: 1 } } } : frictionless(req),
    );
    await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR" });
    expect(await step(payments, id, {})).toMatchObject({
      status: "failed",
      failure: { code: "order_mismatch" },
    });
  });

  it("records a decline", async () => {
    const { payments } = setup((req) =>
      req.path === tx("pay-1")
        ? { body: { result: "FAILURE", response: { gatewayCode: "INSUFFICIENT_FUNDS" } } }
        : frictionless(req),
    );
    await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR" });
    expect(await step(payments, id, {})).toMatchObject({
      status: "failed",
      failure: { code: "insufficient_funds" },
    });
  });

  it("authorizes, captures, refunds and voids with new transaction ids", async () => {
    const { fetch, payments } = setup((req) =>
      /\/transaction\/(capture|refund|void)-\d$/.test(req.path) ? { body: { result: "SUCCESS" } } : frictionless(req),
    );
    await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR", capture: "manual" });
    expect(await step(payments, id, {})).toMatchObject({ status: "authorized" });
    expect(fetch.requests.at(-1)!.body.apiOperation).toBe("AUTHORIZE");
    await payments.capture(id, 6000);
    await payments.refund(id, 1000);
    expect(fetch.requests.at(-2)!).toMatchObject({
      path: expect.stringMatching(/\/transaction\/capture-\d+$/),
      body: { apiOperation: "CAPTURE", transaction: { amount: "60.00", currency: "SAR" } },
    });
    expect(fetch.requests.at(-1)!).toMatchObject({
      path: expect.stringMatching(/\/transaction\/refund-\d+$/),
      body: { apiOperation: "REFUND", transaction: { amount: "10.00" } },
    });
  });

  it("voids an authorization by targeting the authorize transaction", async () => {
    const { fetch, payments } = setup((req) =>
      /\/void-\d+$/.test(req.path) ? { body: { result: "SUCCESS" } } : frictionless(req),
    );
    await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR", capture: "manual" });
    await step(payments, id, {});
    expect(await payments.void(id)).toMatchObject({ status: "voided" });
    expect(fetch.requests.at(-1)!.body).toEqual({
      apiOperation: "VOID",
      transaction: { targetTransactionId: "pay-1" },
    });
  });

  it("syncs a payment whose pay response was lost", async () => {
    let lost = true;
    const { payments } = setup((req) => {
      if (req.method === "PUT" && req.path === tx("pay-1") && lost) {
        lost = false;
        throw new Error("socket hang up");
      }
      if (req.method === "GET" && req.path === `${base}/order/${id}`) {
        return {
          body: {
            ...order,
            totalCapturedAmount: 100,
            transaction: [{ ...approved, transaction: { id: "pay-1", type: "PAYMENT" } }],
          },
        };
      }
      return frictionless(req);
    });
    await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR" });
    await expect(step(payments, id, {})).rejects.toMatchObject({ code: "gateway_error" });
    expect(await payments.get(id)).toMatchObject({ status: "processing" });
    expect(await payments.sync(id)).toMatchObject({
      status: "captured",
      state: { payTransactionId: "pay-1" },
    });
  });
});

describe("mpgs recovery", () => {
  it("keeps a refund the bank still lists as pending", async () => {
    const { payments } = setup((req) => {
      if (isRefund(req.path)) {
        return { body: { result: "PENDING" } };
      }
      if (req.method === "GET" && req.path === `${base}/order/${id}`) {
        return {
          body: {
            ...order,
            totalCapturedAmount: 100,
            totalRefundedAmount: 0,
            transaction: [
              { ...approved, transaction: { id: "pay-1", type: "PAYMENT" } },
              { result: "PENDING", transaction: { id: "refund-3", type: "REFUND" } },
            ],
          },
        };
      }
      return frictionless(req);
    });
    await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR" });
    await step(payments, id, {});
    await expect(payments.refund(id, 4000)).rejects.toMatchObject({ code: "gateway_error" });
    expect(await payments.sync(id)).toMatchObject({ status: "processing", pending: { operation: "refund" } });
    expect(await payments.sync(id)).toMatchObject({ status: "processing", pending: { operation: "refund" } });
    await expect(payments.refund(id, 4000)).rejects.toMatchObject({ code: "invalid_state" });
  });

  it("keeps a refund pending when MPGS doesn't say whether it went through", async () => {
    const { payments } = setup((req) => (isRefund(req.path) ? { body: null } : frictionless(req)));
    await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR" });
    await step(payments, id, {});
    await expect(payments.refund(id, 4000)).rejects.toMatchObject({ code: "gateway_error" });
    expect(await payments.get(id)).toMatchObject({
      status: "processing",
      pending: { operation: "refund", amount: 4000 },
    });
  });

  it("syncs a refund whose response was lost instead of reopening it", async () => {
    let refunded = false;
    const { fetch, payments } = setup((req) => {
      if (isRefund(req.path)) {
        refunded = true;
        throw new Error("socket hang up");
      }
      if (req.method === "GET" && req.path === `${base}/order/${id}`) {
        return {
          body: {
            ...order,
            totalCapturedAmount: 100,
            totalRefundedAmount: refunded ? 40 : 0,
            transaction: [{ ...approved, transaction: { id: "pay-1", type: "PAYMENT" } }],
          },
        };
      }
      return frictionless(req);
    });
    await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR" });
    await step(payments, id);
    await expect(payments.refund(id, 4000)).rejects.toMatchObject({ code: "gateway_error" });
    expect(await payments.get(id)).toMatchObject({
      status: "processing",
      pending: { operation: "refund", amount: 4000 },
    });
    await expect(payments.refund(id, 4000)).rejects.toMatchObject({ code: "invalid_state" });
    expect(await payments.sync(id)).toMatchObject({
      status: "partially_refunded",
      refundedAmount: 4000,
      pending: undefined,
    });
    expect(fetch.requests.filter((r) => isRefund(r.path))).toHaveLength(1);
  });

  it("accepts a sync after the payment is captured", async () => {
    const { payments } = setup((req) =>
      req.method === "GET" && req.path === `${base}/order/${id}`
        ? {
            body: {
              ...order,
              totalCapturedAmount: 100,
              transaction: [{ ...approved, transaction: { id: "pay-1", type: "PAYMENT" } }],
            },
          }
        : frictionless(req),
    );
    await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR" });
    await step(payments, id);
    expect(await payments.sync(id)).toMatchObject({ status: "captured", capturedAmount: 10_000 });
  });

  it("rejects a stale step from a repeated browser request", async () => {
    const { payments } = setup(frictionless);
    const created = await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR" });
    await payments.advance(id, { step: created.version });
    await expect(payments.advance(id, { step: created.version })).rejects.toMatchObject({
      code: expect.stringMatching(/conflict|invalid_state/),
    });
  });

  it("refuses a gateway URL without https", () => {
    expect(() =>
      mpgs({
        merchantId: "m",
        password: "p",
        baseUrl: "http://gateway.example",
        returnUrl: "https://shop.example/r",
      }),
    ).toThrow("https");
  });
});

describe("parseMpgsWebhook", () => {
  it("refuses to run without a configured secret", async () => {
    const request = new Request("https://shop.example/webhooks/mpgs", {
      method: "POST",
      body: "{}",
    });
    await expect(parseMpgsWebhook(request, "")).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("rejects a wrong secret", async () => {
    await expect(parseMpgsWebhook(webhook("nope"), "right")).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("returns the payment to sync", async () => {
    expect(await parseMpgsWebhook(webhook("right"), "right")).toMatchObject({
      paymentId: id,
      transactionId: "pay-1",
      notificationId: "n1",
    });
  });
});

function webhook(secret: string): Request {
  return new Request("https://shop.example/webhooks/mpgs", {
    method: "POST",
    headers: { "x-notification-secret": secret, "x-notification-id": "n1" },
    body: JSON.stringify({ order: { id }, transaction: { id: "pay-1" } }),
  });
}

function isRefund(path: string): boolean {
  return /\/transaction\/refund-\d+$/.test(path);
}
