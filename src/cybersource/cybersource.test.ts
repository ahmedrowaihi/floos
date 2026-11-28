import { describe, expect, it } from "vite-plus/test";
import { field } from "../core/json.ts";
import { createPayments } from "../core/payments.ts";
import { memoryStore, mockFetch } from "../testing/index.ts";
import type { Route } from "../testing/index.ts";
import { cybersource, cybersourceHost, signRequest } from "./index.ts";
import type { Payments } from "../core/payments.ts";
import type { JsonObject, RequestContext } from "../core/types.ts";

async function step(payments: Payments, id: string, data: JsonObject = {}, context?: RequestContext) {
  return payments.advance(id, { step: (await payments.get(id)).version, data }, context);
}

const credentials = {
  merchantId: "floos_test",
  keyId: "key-1",
  sharedSecret: btoa("0123456789abcdef0123456789abcdef"),
};
const id = "pay_1";

function decode(part: string): any {
  return JSON.parse(atob(part.replaceAll("-", "+").replaceAll("_", "/")));
}

describe("signRequest", () => {
  it("signs method, path, host and a body digest with HS256", async () => {
    const body = JSON.stringify({ hello: "world" });
    const token = await signRequest(
      credentials,
      { method: "POST", host: "apitest.cybersource.com", path: "/pts/v2/payments", body },
      1_700_000_000_000,
    );
    const [header = "", claims = "", signature = ""] = token.split(".");
    expect(decode(header)).toEqual({ alg: "HS256", kid: "key-1", typ: "JWT" });
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)));
    expect(decode(claims)).toMatchObject({
      iat: 1_700_000_000,
      exp: 1_700_000_120,
      iss: "floos_test",
      "request-host": "apitest.cybersource.com",
      "request-method": "post",
      "request-resource-path": "/pts/v2/payments",
      "v-c-jwt-version": "2",
      "v-c-merchant-id": "floos_test",
      digest: btoa(Array.from(digest, (byte) => String.fromCharCode(byte)).join("")),
      digestAlgorithm: "SHA-256",
    });
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode("0123456789abcdef0123456789abcdef"),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const raw = Uint8Array.from(
      atob(signature.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (signature.length % 4)) % 4)),
      (c) => c.charCodeAt(0),
    );
    expect(await crypto.subtle.verify("HMAC", key, raw, new TextEncoder().encode(`${header}.${claims}`))).toBe(true);
  });

  it("omits the digest when there is no body", async () => {
    const token = await signRequest(credentials, {
      method: "GET",
      host: "api.cybersource.com",
      path: "/tss/v2/transactions/1",
    });
    expect(decode(token.split(".")[1]!)).not.toHaveProperty("digest");
  });
});

describe("cybersource", () => {
  const ddcUrl = "https://centinelapistag.cardinalcommerce.com/V1/Cruise/Collect";

  function setup(payments: Route) {
    const fetch = mockFetch((req) => {
      if (req.path === "/microform/v2/sessions") {
        return { status: 201, body: "header.payload.signature" };
      }
      if (req.path === "/risk/v1/authentication-setups") {
        return {
          status: 201,
          body: {
            status: "COMPLETED",
            consumerAuthenticationInformation: {
              accessToken: "ddc-jwt",
              deviceDataCollectionUrl: ddcUrl,
              referenceId: "ref-1",
            },
          },
        };
      }
      return payments(req);
    });
    const gateway = cybersource({
      merchantId: credentials.merchantId,
      keyId: credentials.keyId,
      sharedSecret: credentials.sharedSecret,
      environment: "test",
      region: "sa",
      returnUrl: "https://shop.example/pay/return",
      targetOrigins: ["https://shop.example"],
      fetch,
    });
    return {
      fetch,
      payments: createPayments({ gateway, store: memoryStore(), createId: () => id }),
    };
  }

  const authorized = { status: 201, body: { id: "csid-1", status: "AUTHORIZED" } };

  it("uses the Saudi data centre when asked", () => {
    expect(cybersourceHost("test", "sa")).toBe("apitest.sa.cybersource.com");
    expect(cybersourceHost("production")).toBe("api.cybersource.com");
  });

  it("collects the card, device data, then authorizes frictionlessly", async () => {
    const { fetch, payments } = setup((req) => {
      if (req.path === "/pts/v2/payments") {
        return authorized;
      }
      return undefined;
    });
    const created = await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR" });
    expect(created.action).toEqual({
      type: "collect_card",
      gateway: "cybersource",
      data: { captureContext: "header.payload.signature" },
    });
    expect(fetch.requests[0]!.headers.authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);

    const device = await step(payments, id, {
      transientToken: "tt-1",
      browser: { screenWidth: 1280 },
    });
    expect(device.action).toEqual({
      type: "frame",
      visible: false,
      content: { url: ddcUrl, fields: { JWT: "ddc-jwt" } },
      resume: { origin: "https://centinelapistag.cardinalcommerce.com", timeoutMs: 10_000 },
    });

    expect(await step(payments, id, {}, { ipAddress: "1.2.3.4" })).toMatchObject({
      status: "captured",
      state: { paymentId: "csid-1" },
    });
    expect(fetch.requests.at(-1)!.body).toMatchObject({
      processingInformation: { capture: true, actionList: ["CONSUMER_AUTHENTICATION"] },
      tokenInformation: { transientTokenJwt: "tt-1" },
      orderInformation: { amountDetails: { totalAmount: "100.00", currency: "SAR" } },
      consumerAuthenticationInformation: {
        referenceId: "ref-1",
        returnUrl: "https://shop.example/pay/return",
      },
      deviceInformation: { ipAddress: "1.2.3.4", httpBrowserScreenWidth: "1280" },
    });
  });

  it("steps up to a challenge and validates it", async () => {
    const { fetch, payments } = setup((req) => {
      if (req.path !== "/pts/v2/payments") {
        return undefined;
      }
      if (field(req.body, "processingInformation", "actionList", 0) === "CONSUMER_AUTHENTICATION") {
        return {
          status: 201,
          body: {
            status: "PENDING_AUTHENTICATION",
            consumerAuthenticationInformation: {
              stepUpUrl: "https://acs.example/challenge",
              accessToken: "stepup-jwt",
              authenticationTransactionId: "atx-1",
            },
          },
        };
      }
      return authorized;
    });
    await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR", capture: "manual" });
    await step(payments, id, { transientToken: "tt-1" });
    const challenge = await step(payments, id, {});
    expect(challenge.action).toEqual({
      type: "frame",
      visible: true,
      content: { url: "https://acs.example/challenge", fields: { JWT: "stepup-jwt", MD: id } },
      resume: "return",
    });
    expect(await step(payments, id, { TransactionId: "spoofed" })).toMatchObject({
      status: "authorized",
    });
    expect(fetch.requests.at(-1)!.body).toMatchObject({
      processingInformation: { capture: false, actionList: ["VALIDATE_CONSUMER_AUTHENTICATION"] },
      consumerAuthenticationInformation: { authenticationTransactionId: "atx-1" },
    });
  });

  it("records a decline", async () => {
    const { payments } = setup((req) => {
      if (req.path !== "/pts/v2/payments") {
        return undefined;
      }
      return {
        status: 201,
        body: { id: "csid-1", status: "DECLINED", errorInformation: { reason: "INSUFFICIENT_FUND" } },
      };
    });
    await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR" });
    await step(payments, id, { transientToken: "tt-1" });
    expect(await step(payments, id, {})).toMatchObject({
      status: "failed",
      failure: { code: "insufficient_fund" },
    });
  });

  it("captures, refunds the capture and reverses authorizations", async () => {
    const { fetch, payments } = setup((req) => {
      if (req.path === "/pts/v2/payments") {
        return authorized;
      }
      if (req.path === "/pts/v2/payments/csid-1/captures") {
        return { status: 201, body: { id: "cap-1", status: "PENDING" } };
      }
      if (req.path === "/pts/v2/captures/cap-1/refunds") {
        return { status: 201, body: { id: "ref-1", status: "PENDING" } };
      }
      if (req.path === "/pts/v2/payments/csid-1/reversals") {
        return { status: 201, body: { id: "rev-1", status: "REVERSED" } };
      }
      return undefined;
    });
    await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR", capture: "manual" });
    await step(payments, id, { transientToken: "tt-1" });
    await step(payments, id, {});
    await payments.capture(id, 7500);
    expect(await payments.refund(id, 2500)).toMatchObject({
      status: "partially_refunded",
      refundedAmount: 2500,
    });
    expect(fetch.requests.at(-1)!.body).toMatchObject({
      orderInformation: { amountDetails: { totalAmount: "25.00" } },
    });
  });

  it("keeps an authorization when the status lookup is down", async () => {
    const { payments } = setup((req) => {
      if (req.path === "/pts/v2/payments") {
        return authorized;
      }
      if (req.path === "/tss/v2/transactions/csid-1") {
        return { status: 503, body: {} };
      }
      return undefined;
    });
    await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR", capture: "manual" });
    await step(payments, id, { transientToken: "tt-1" });
    await step(payments, id);
    await expect(payments.sync(id)).rejects.toMatchObject({ code: "gateway_error" });
    expect(await payments.get(id)).toMatchObject({ status: "authorized" });
  });

  it("keeps an interrupted capture unresolved instead of trusting the authorization", async () => {
    const { payments } = setup((req) => {
      if (req.path === "/pts/v2/payments") {
        return authorized;
      }
      if (req.path === "/pts/v2/payments/csid-1/captures") {
        throw new Error("socket hang up");
      }
      if (req.path === "/tss/v2/transactions/csid-1") {
        return { body: { applicationInformation: { reasonCode: "100" } } };
      }
      return undefined;
    });
    await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR", capture: "manual" });
    await step(payments, id, { transientToken: "tt-1" });
    await step(payments, id);
    await expect(payments.capture(id)).rejects.toMatchObject({ code: "gateway_error" });
    const unknown = { status: "processing", pending: { operation: "capture" }, failure: { code: "status_unknown" } };
    expect(await payments.sync(id)).toMatchObject(unknown);
    expect(await payments.sync(id)).toMatchObject(unknown);
  });

  it("leaves a capture retryable when Cybersource rejects the request", async () => {
    const { payments } = setup((req) => {
      if (req.path === "/pts/v2/payments") {
        return authorized;
      }
      if (req.path === "/pts/v2/payments/csid-1/captures") {
        return { status: 401, body: { response: { rmsg: "Authentication Failed" } } };
      }
      return undefined;
    });
    await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR", capture: "manual" });
    await step(payments, id, { transientToken: "tt-1" });
    await step(payments, id);
    expect(await payments.capture(id)).toMatchObject({ status: "authorized", pending: undefined });
  });

  it("requires a transient token from the card fields", async () => {
    const { payments } = setup(() => undefined);
    await payments.create({ orderId: "o1", amount: 10_000, currency: "SAR" });
    await expect(step(payments, id, {})).rejects.toMatchObject({ code: "gateway_error" });
  });
});
