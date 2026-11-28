import { describe, expect, it } from "vite-plus/test";
import { createPayments } from "../core/payments.ts";
import { memoryStore, mockFetch } from "../testing/index.ts";
import type { Route } from "../testing/index.ts";
import { mpgs, parseMpgsWebhook } from "./index.ts";

const base = "/api/rest/version/100/merchant/TEST123";
const id = "pay_1";
const order = { id, amount: 100, currency: "SAR" };

function setup(transactions: Route) {
  const fetch = mockFetch((req) => {
    if (req.method === "POST" && req.path === `${base}/session`)
      return { status: 201, body: { session: { id: "SESSION1" } } };
    if (req.method === "PUT" && req.path === `${base}/session/SESSION1`)
      return { body: { session: { id: "SESSION1" } } };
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
  if (req.path === tx("auth-1") && req.body.apiOperation === "INITIATE_AUTHENTICATION")
    return { body: available };
  if (req.path === tx("auth-1") && req.body.apiOperation === "AUTHENTICATE_PAYER") {
    return {
      body: {
        result: "SUCCESS",
        response: { gatewayRecommendation: "PROCEED" },
        transaction: { authenticationStatus: "AUTHENTICATION_SUCCESSFUL" },
      },
    };
  }
  if (req.path === tx("pay-1")) return { body: approved };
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
        scriptUrl:
          "https://test-gateway.mastercard.com/form/version/100/merchant/TEST123/session.js",
      },
    });
    expect(fetch.requests[0]!.headers.authorization).toBe(
      `Basic ${btoa("merchant.TEST123:secret")}`,
    );
    expect(fetch.requests[1]!.body).toEqual({ order: { amount: "100.00", currency: "SAR", id } });
  });

  it("pays after frictionless 3-D Secure", async () => {
    const { fetch, payments } = setup(frictionless);
    await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR" });
    const payment = await payments.advance(
      id,
      { browser: { screenWidth: 1280 } },
      { ipAddress: "1.2.3.4" },
    );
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
    const method = await payments.advance(id, {});
    expect(method.action).toEqual({
      type: "frame",
      visible: false,
      content: { html: "<form id=method></form>" },
      resume: "now",
    });
    const challenge = await payments.advance(id, {});
    expect(challenge.action).toMatchObject({ type: "frame", visible: true, resume: "return" });
    expect(await payments.advance(id, { anything: "ignored" })).toMatchObject({
      status: "captured",
    });
  });

  it("fails when the gateway answers for a different amount", async () => {
    const { payments } = setup((req) =>
      req.path === tx("pay-1")
        ? { body: { ...approved, order: { ...order, amount: 1 } } }
        : frictionless(req),
    );
    await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR" });
    expect(await payments.advance(id, {})).toMatchObject({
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
    expect(await payments.advance(id, {})).toMatchObject({
      status: "failed",
      failure: { code: "insufficient_funds" },
    });
  });

  it("authorizes, captures, refunds and voids with new transaction ids", async () => {
    const { fetch, payments } = setup((req) =>
      /\/transaction\/(capture|refund|void)-\d$/.test(req.path)
        ? { body: { result: "SUCCESS" } }
        : frictionless(req),
    );
    await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR", capture: "manual" });
    expect(await payments.advance(id, {})).toMatchObject({ status: "authorized" });
    expect(fetch.requests.at(-1)!.body.apiOperation).toBe("AUTHORIZE");
    await payments.capture(id, 6_000);
    await payments.refund(id, 1_000);
    expect(fetch.requests.at(-2)!).toMatchObject({
      path: tx("capture-1"),
      body: { apiOperation: "CAPTURE", transaction: { amount: "60.00", currency: "SAR" } },
    });
    expect(fetch.requests.at(-1)!).toMatchObject({
      path: tx("refund-2"),
      body: { apiOperation: "REFUND", transaction: { amount: "10.00" } },
    });
  });

  it("voids an authorization by targeting the authorize transaction", async () => {
    const { fetch, payments } = setup((req) =>
      req.path.endsWith("/void-1") ? { body: { result: "SUCCESS" } } : frictionless(req),
    );
    await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR", capture: "manual" });
    await payments.advance(id, {});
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
            transaction: [{ ...approved, transaction: { id: "pay-1", type: "PAYMENT" } }],
          },
        };
      }
      return frictionless(req);
    });
    await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR" });
    await expect(payments.advance(id, {})).rejects.toMatchObject({ code: "gateway_error" });
    expect(await payments.get(id)).toMatchObject({ status: "processing" });
    expect(await payments.sync(id)).toMatchObject({
      status: "captured",
      state: { payTransactionId: "pay-1" },
    });
  });
});

describe("parseMpgsWebhook", () => {
  const request = (secret: string) =>
    new Request("https://shop.example/webhooks/mpgs", {
      method: "POST",
      headers: { "x-notification-secret": secret, "x-notification-id": "n1" },
      body: JSON.stringify({ order: { id }, transaction: { id: "pay-1" } }),
    });

  it("rejects a wrong secret", async () => {
    await expect(parseMpgsWebhook(request("nope"), "right")).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("returns the payment to sync", async () => {
    expect(await parseMpgsWebhook(request("right"), "right")).toMatchObject({
      paymentId: id,
      transactionId: "pay-1",
      notificationId: "n1",
    });
  });
});
