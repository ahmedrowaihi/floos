import { readBrowser } from "../core/browser.ts";
import type { BrowserInfo } from "../core/browser.ts";
import { FloosError } from "../core/errors.ts";
import { sendJson } from "../core/http.ts";
import { field, object, oneOf, text } from "../core/json.ts";
import { toDecimal } from "../core/money.ts";
import { approved } from "../core/step.ts";
import type { Exchange, Gateway, Json, JsonObject, Outcome, Payment, RequestContext, Step } from "../core/types.ts";
import { signRequest } from "./jwt.ts";
import type { CybersourceCredentials } from "./jwt.ts";

export type { CybersourceCredentials } from "./jwt.ts";
export { signRequest } from "./jwt.ts";

export interface CybersourceOptions extends CybersourceCredentials {
  environment: "test" | "production";
  /** `sa` uses the Saudi data centre (`api.sa.cybersource.com`), which mada processing requires. */
  region?: "global" | "sa";
  /** Your page that answers the bank's 3-D Secure step-up with `returnPage()`. */
  returnUrl: string;
  /** Origins allowed to host the card fields, e.g. `["https://shop.example"]`. */
  targetOrigins: Array<string>;
  allowedCardNetworks?: Array<string>;
  fetch?: typeof fetch;
}

const stages = ["card", "device", "challenge"] as const;

type CybersourceState = {
  stage?: (typeof stages)[number];
  transientToken?: string;
  referenceId?: string;
  browser: BrowserInfo;
  authenticationTransactionId?: string;
  paymentId?: string;
  captureId?: string;
};

/** The fields floos reads from a Cybersource payment or authentication response. */
type CybersourceResult = {
  id?: string;
  status?: string;
  reason?: string;
  message?: string;
  accessToken?: string;
  authenticationTransactionId?: string;
  deviceDataCollectionUrl?: string;
  referenceId?: string;
  stepUpUrl?: string;
};

const environmentHosts = { test: "apitest", production: "api" };
const regionHosts = { global: "", sa: "sa." };

export function cybersourceHost(environment: "test" | "production", region: "global" | "sa" = "global"): string {
  return `${environmentHosts[environment]}.${regionHosts[region]}cybersource.com`;
}

/** @experimental Built from Cybersource's docs; not yet verified against a live sandbox. */
export function cybersource(options: CybersourceOptions): Gateway {
  const host = cybersourceHost(options.environment, options.region);
  const fetcher = options.fetch ?? fetch;

  async function call(operation: string, method: string, path: string, payload?: unknown) {
    let body: string | undefined;
    if (payload !== undefined) {
      body = JSON.stringify(payload);
    }
    const token = await signRequest(options, { method, host, path, body });
    return sendJson(fetcher, operation, `https://${host}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
      payload,
    });
  }

  async function authorize(payment: Payment, actionList: Array<string>, extra: JsonObject): Promise<Step> {
    const payload: JsonObject = {
      clientReferenceInformation: reference(payment),
      processingInformation: { capture: payment.capture === "auto", actionList },
      tokenInformation: { transientTokenJwt: stateOf(payment).transientToken },
      orderInformation: { amountDetails: amountDetails(payment), billTo: billTo(payment) },
    };
    const res = await call("authorize", "POST", "/pts/v2/payments", Object.assign(payload, extra));
    return authorizationStep(payment, readResult(res.body), [res.exchange]);
  }

  async function setupAuthentication(payment: Payment, input: JsonObject): Promise<Step> {
    const transientToken = text(input, "transientToken");
    if (!transientToken) {
      throw new FloosError("invalid_input", "transientToken is required");
    }
    const res = await call("setup_authentication", "POST", "/risk/v1/authentication-setups", {
      clientReferenceInformation: reference(payment),
      tokenInformation: { transientToken },
    });
    const { deviceDataCollectionUrl, accessToken, referenceId } = readResult(res.body);
    if (!deviceDataCollectionUrl || !accessToken) {
      return { status: "failed", failure: { code: "authentication_unavailable" }, exchanges: [res.exchange] };
    }
    return {
      status: "requires_action",
      state: { stage: "device", transientToken, referenceId, browser: readBrowser(field(input, "browser")) },
      action: {
        type: "frame",
        visible: false,
        content: { url: deviceDataCollectionUrl, fields: { JWT: accessToken } },
        resume: { origin: new URL(deviceDataCollectionUrl).origin, timeoutMs: 10_000 },
      },
      exchanges: [res.exchange],
    };
  }

  async function followOn(
    path: string,
    operation: string,
    payload: JsonObject,
    okStatus: string,
  ): Promise<Outcome & { id?: string }> {
    const res = await call(operation, "POST", path, payload);
    const result = readResult(res.body);
    const ok = result.status === okStatus;
    if (!ok && (res.status >= 500 || (res.status < 400 && !result.status))) {
      // No clear answer: Cybersource may have done it, so `sync` must not reopen the payment.
      // A 4xx is a definite rejection and leaves the payment retryable.
      throw new FloosError("gateway_error", `Cybersource ${operation} result is unknown`, res.body);
    }
    const outcome: Outcome & { id?: string } = { ok, id: result.id, exchanges: [res.exchange] };
    if (!ok) {
      outcome.failure = { code: failureCode(result, "failed") };
    }
    return outcome;
  }

  return {
    name: "cybersource",

    async start() {
      const res = await call("create_capture_context", "POST", "/microform/v2/sessions", {
        clientVersion: "v2",
        targetOrigins: options.targetOrigins,
        allowedCardNetworks: options.allowedCardNetworks ?? ["VISA", "MASTERCARD", "MADA", "AMEX"],
        allowedPaymentTypes: ["CARD"],
      });
      // Cybersource returns the capture context as a bare JWT rather than JSON.
      const captureContext = res.text.trim();
      if (res.status >= 400 || !captureContext) {
        throw new FloosError("gateway_error", "Cybersource did not return a capture context", res.body);
      }
      return {
        status: "requires_action",
        state: { stage: "card" },
        action: { type: "collect_card", gateway: "cybersource", data: { captureContext } },
        exchanges: [res.exchange],
      };
    },

    advance(payment, input, context) {
      const state = stateOf(payment);
      if (state.stage === "card") {
        return setupAuthentication(payment, input);
      }
      if (state.stage === "device") {
        return authorize(payment, ["CONSUMER_AUTHENTICATION"], {
          consumerAuthenticationInformation: {
            referenceId: state.referenceId,
            returnUrl: options.returnUrl,
            acsWindowSize: "05",
          },
          deviceInformation: deviceInformation(state.browser, context),
        });
      }
      if (state.stage === "challenge") {
        return authorize(payment, ["VALIDATE_CONSUMER_AUTHENTICATION"], {
          consumerAuthenticationInformation: { authenticationTransactionId: state.authenticationTransactionId },
        });
      }
      throw new FloosError("invalid_state", `Payment ${payment.id} has no Cybersource session`);
    },

    async capture(payment, value) {
      const outcome = await followOn(
        `/pts/v2/payments/${stateOf(payment).paymentId}/captures`,
        "capture",
        {
          clientReferenceInformation: reference(payment),
          orderInformation: { amountDetails: amountDetails(payment, value) },
        },
        "PENDING",
      );
      outcome.state = { captureId: outcome.id };
      return outcome;
    },

    refund(payment, value) {
      const { paymentId, captureId } = stateOf(payment);
      let path = `/pts/v2/payments/${paymentId}/refunds`;
      if (captureId) {
        path = `/pts/v2/captures/${captureId}/refunds`;
      }
      return followOn(
        path,
        "refund",
        {
          clientReferenceInformation: reference(payment),
          orderInformation: { amountDetails: amountDetails(payment, value) },
        },
        "PENDING",
      );
    },

    void(payment) {
      return followOn(
        `/pts/v2/payments/${stateOf(payment).paymentId}/reversals`,
        "reversal",
        {
          clientReferenceInformation: reference(payment),
          reversalInformation: { amountDetails: amountDetails(payment) },
        },
        "REVERSED",
      );
    },

    /**
     * Confirms an authorization by its id. Captures, refunds and reversals interrupted mid-call
     * can't be read back here yet; they're reported as `status_unknown` to check in the Business Center.
     */
    async retrieve(payment) {
      const { paymentId } = stateOf(payment);
      if (payment.status === "requires_action") {
        return { status: "requires_action", action: payment.action };
      }
      if (!paymentId || (payment.pending && payment.pending.operation !== "advance")) {
        return {
          status: payment.status,
          failure: { code: "status_unknown", message: "Check the payment in the Business Center" },
        };
      }
      const res = await call("retrieve", "GET", `/tss/v2/transactions/${paymentId}`);
      if (res.status >= 400) {
        throw new FloosError("gateway_error", "Cybersource transaction lookup failed", res.body);
      }
      const reasonCode = scalar(field(res.body, "applicationInformation", "reasonCode"));
      if (reasonCode !== "100") {
        return { status: "failed", failure: { code: `reason_${reasonCode}` }, exchanges: [res.exchange] };
      }
      if (payment.status !== "processing") {
        return { status: payment.status, exchanges: [res.exchange] };
      }
      const step = approved(payment);
      step.exchanges = [res.exchange];
      return step;
    },
  };
}

function stateOf(payment: Payment): CybersourceState {
  const { state } = payment;
  return {
    stage: oneOf(field(state, "stage"), stages),
    transientToken: text(state, "transientToken"),
    referenceId: text(state, "referenceId"),
    browser: readBrowser(field(state, "browser")),
    authenticationTransactionId: text(state, "authenticationTransactionId"),
    paymentId: text(state, "paymentId"),
    captureId: text(state, "captureId"),
  };
}

function readResult(body: Json | undefined): CybersourceResult {
  const auth = object(body, "consumerAuthenticationInformation");
  return {
    id: text(body, "id"),
    status: text(body, "status"),
    reason: text(body, "errorInformation", "reason") ?? text(body, "reason"),
    message: text(body, "errorInformation", "message") ?? text(body, "message"),
    accessToken: text(auth, "accessToken"),
    authenticationTransactionId: text(auth, "authenticationTransactionId"),
    deviceDataCollectionUrl: text(auth, "deviceDataCollectionUrl"),
    referenceId: text(auth, "referenceId"),
    stepUpUrl: text(auth, "stepUpUrl"),
  };
}

function authorizationStep(payment: Payment, result: CybersourceResult, exchanges: Array<Exchange>): Step {
  switch (result.status) {
    case "AUTHORIZED": {
      const step = approved(payment);
      step.state = { paymentId: result.id };
      step.exchanges = exchanges;
      return step;
    }
    case "AUTHORIZED_PENDING_REVIEW":
      return { status: "processing", state: { paymentId: result.id }, exchanges };
    case "PENDING_AUTHENTICATION":
      if (!result.stepUpUrl || !result.accessToken) {
        return { status: "failed", failure: { code: "authentication_unavailable" }, exchanges };
      }
      return {
        status: "requires_action",
        state: { stage: "challenge", authenticationTransactionId: result.authenticationTransactionId },
        action: {
          type: "frame",
          visible: true,
          content: { url: result.stepUpUrl, fields: { JWT: result.accessToken, MD: payment.id } },
          resume: "return",
        },
        exchanges,
      };
    default:
      return {
        status: "failed",
        state: { paymentId: result.id },
        failure: { code: failureCode(result, "declined"), message: result.message },
        exchanges,
      };
  }
}

function failureCode(result: CybersourceResult, fallback: string): string {
  return (result.reason ?? result.status ?? fallback).toLowerCase();
}

function reference(payment: Payment): JsonObject {
  return { code: payment.id };
}

function amountDetails(payment: Payment, value: number = payment.amount): JsonObject {
  return { totalAmount: toDecimal(value, payment.currency), currency: payment.currency };
}

function billTo(payment: Payment): JsonObject {
  const c = payment.customer ?? {};
  return {
    firstName: c.firstName,
    lastName: c.lastName,
    email: c.email,
    phoneNumber: c.phone,
    address1: c.address1,
    locality: c.locality,
    administrativeArea: c.administrativeArea,
    postalCode: c.postalCode,
    country: c.country,
  };
}

function deviceInformation(browser: BrowserInfo, context: RequestContext): JsonObject {
  return {
    ipAddress: context.ipAddress,
    userAgentBrowserValue: context.userAgent,
    httpAcceptBrowserValue: context.acceptHeader ?? "text/html",
    httpAcceptContent: context.acceptHeader ?? "text/html",
    httpBrowserLanguage: browser.language,
    httpBrowserJavaEnabled: "N",
    httpBrowserJavaScriptEnabled: "Y",
    httpBrowserColorDepth: scalar(browser.colorDepth),
    httpBrowserScreenHeight: scalar(browser.screenHeight),
    httpBrowserScreenWidth: scalar(browser.screenWidth),
    httpBrowserTimeDifference: scalar(browser.timeZone),
  };
}

/** Cybersource sends and expects some numbers as strings. */
function scalar(value: Json | undefined): string | undefined {
  if (typeof value === "number" || typeof value === "string") {
    return String(value);
  }
  return undefined;
}
