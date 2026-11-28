import { FloosError } from "../core/errors.ts";
import { sendJson } from "../core/http.ts";
import { toDecimal } from "../core/money.ts";
import type { Exchange, Gateway, Outcome, Payment, RequestContext, Step } from "../core/types.ts";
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

interface CybersourceState {
  stage: "card" | "device" | "challenge";
  transientToken?: string;
  referenceId?: string;
  browser?: Record<string, unknown>;
  authenticationTransactionId?: string;
  paymentId?: string;
  captureId?: string;
}

/** The fields floos reads from Cybersource responses. */
interface CybersourceResponse {
  id?: string;
  status?: string;
  reason?: string;
  message?: string;
  errorInformation?: { reason?: string; message?: string };
  consumerAuthenticationInformation?: {
    accessToken?: string;
    authenticationTransactionId?: string;
    deviceDataCollectionUrl?: string;
    referenceId?: string;
    stepUpUrl?: string;
  };
  applicationInformation?: { reasonCode?: string | number };
  /** The capture context, which Cybersource returns as a bare JWT rather than JSON. */
  raw?: string;
}

export function cybersourceHost(environment: "test" | "production", region: "global" | "sa" = "global"): string {
  return `${environment === "test" ? "apitest" : "api"}.${region === "sa" ? "sa." : ""}cybersource.com`;
}

/** @experimental Built from Cybersource's docs; not yet verified against a live sandbox. */
export function cybersource(options: CybersourceOptions): Gateway {
  const host = cybersourceHost(options.environment, options.region);
  const fetcher = options.fetch ?? fetch;

  async function call(operation: string, method: string, path: string, payload?: unknown) {
    const token = await signRequest(options, {
      method,
      host,
      path,
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    return sendJson<CybersourceResponse>(fetcher, operation, `https://${host}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
      payload,
    });
  }

  const stateOf = (payment: Payment) => payment.state as unknown as CybersourceState;
  const reference = (payment: Payment) => ({ code: payment.id });
  const amountDetails = (payment: Payment, value = payment.amount) => ({
    totalAmount: toDecimal(value, payment.currency),
    currency: payment.currency,
  });

  function authorizationStep(payment: Payment, body: CybersourceResponse, exchanges: Array<Exchange>): Step {
    const auth = body.consumerAuthenticationInformation ?? {};
    switch (body.status) {
      case "AUTHORIZED":
        return { ...approved(payment), state: { paymentId: body.id }, exchanges };
      case "AUTHORIZED_PENDING_REVIEW":
        return { status: "processing", state: { paymentId: body.id }, exchanges };
      case "PENDING_AUTHENTICATION":
        if (!auth.stepUpUrl || !auth.accessToken) {
          return { status: "failed", failure: { code: "authentication_unavailable" }, exchanges };
        }
        return {
          status: "requires_action",
          state: { stage: "challenge", authenticationTransactionId: auth.authenticationTransactionId },
          action: {
            type: "frame",
            visible: true,
            content: { url: auth.stepUpUrl, fields: { JWT: auth.accessToken, MD: payment.id } },
            resume: "return",
          },
          exchanges,
        };
      default:
        return {
          status: "failed",
          state: { paymentId: body.id },
          failure: { code: failureCode(body, "declined"), message: body.errorInformation?.message ?? body.message },
          exchanges,
        };
    }
  }

  async function authorize(payment: Payment, actionList: Array<string>, extra: Record<string, unknown>): Promise<Step> {
    const res = await call("authorize", "POST", "/pts/v2/payments", {
      clientReferenceInformation: reference(payment),
      processingInformation: { capture: payment.capture === "auto", actionList },
      tokenInformation: { transientTokenJwt: stateOf(payment).transientToken },
      orderInformation: { amountDetails: amountDetails(payment), billTo: billTo(payment) },
      ...extra,
    });
    return authorizationStep(payment, res.body, [res.exchange]);
  }

  async function setupAuthentication(payment: Payment, input: Record<string, unknown>): Promise<Step> {
    if (typeof input.transientToken !== "string") {
      throw new FloosError("invalid_input", "transientToken is required");
    }
    const res = await call("setup_authentication", "POST", "/risk/v1/authentication-setups", {
      clientReferenceInformation: reference(payment),
      tokenInformation: { transientToken: input.transientToken },
    });
    const auth = res.body.consumerAuthenticationInformation;
    if (!auth?.deviceDataCollectionUrl || !auth.accessToken) {
      return { status: "failed", failure: { code: "authentication_unavailable" }, exchanges: [res.exchange] };
    }
    return {
      status: "requires_action",
      state: {
        stage: "device",
        transientToken: input.transientToken,
        referenceId: auth.referenceId,
        browser: input.browser ?? {},
      },
      action: {
        type: "frame",
        visible: false,
        content: { url: auth.deviceDataCollectionUrl, fields: { JWT: auth.accessToken } },
        resume: { origin: new URL(auth.deviceDataCollectionUrl).origin, timeoutMs: 10_000 },
      },
      exchanges: [res.exchange],
    };
  }

  async function followOn(
    path: string,
    operation: string,
    payload: unknown,
    okStatus: string,
  ): Promise<Outcome & { id?: string }> {
    const res = await call(operation, "POST", path, payload);
    const ok = res.body.status === okStatus;
    return {
      ok,
      id: res.body.id,
      failure: ok ? undefined : { code: failureCode(res.body, "failed") },
      exchanges: [res.exchange],
    };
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
      const captureContext = res.body.raw;
      if (res.status >= 400 || typeof captureContext !== "string") {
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
          deviceInformation: deviceInformation(state.browser ?? {}, context),
        });
      }
      return authorize(payment, ["VALIDATE_CONSUMER_AUTHENTICATION"], {
        consumerAuthenticationInformation: { authenticationTransactionId: state.authenticationTransactionId },
      });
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
      return { ...outcome, state: { captureId: outcome.id } };
    },

    refund(payment, value) {
      const { paymentId, captureId } = stateOf(payment);
      return followOn(
        captureId ? `/pts/v2/captures/${captureId}/refunds` : `/pts/v2/payments/${paymentId}/refunds`,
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
      const reasonCode = String(res.body.applicationInformation?.reasonCode);
      if (reasonCode !== "100") {
        return { status: "failed", failure: { code: `reason_${reasonCode}` }, exchanges: [res.exchange] };
      }
      return {
        ...(payment.status === "processing" ? approved(payment) : { status: payment.status }),
        exchanges: [res.exchange],
      };
    },
  };
}

function approved(payment: Payment): Step {
  return payment.capture === "auto" ? { status: "captured", capturedAmount: payment.amount } : { status: "authorized" };
}

function failureCode(body: CybersourceResponse, fallback: string): string {
  return String(body.errorInformation?.reason ?? body.reason ?? body.status ?? fallback).toLowerCase();
}

function billTo(payment: Payment) {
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

function deviceInformation(browser: Record<string, unknown>, context: RequestContext) {
  return {
    ipAddress: context.ipAddress,
    userAgentBrowserValue: context.userAgent,
    httpAcceptBrowserValue: context.acceptHeader ?? "text/html",
    httpAcceptContent: context.acceptHeader ?? "text/html",
    httpBrowserLanguage: browser.language,
    httpBrowserJavaEnabled: "N",
    httpBrowserJavaScriptEnabled: "Y",
    httpBrowserColorDepth: text(browser.colorDepth),
    httpBrowserScreenHeight: text(browser.screenHeight),
    httpBrowserScreenWidth: text(browser.screenWidth),
    httpBrowserTimeDifference: text(browser.timeZone),
  };
}

function text(value: unknown): string | undefined {
  return typeof value === "number" || typeof value === "string" ? String(value) : undefined;
}
