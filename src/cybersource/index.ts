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
  targetOrigins: string[];
  allowedCardNetworks?: string[];
  fetch?: typeof fetch;
}

interface CybersourceState {
  stage?: "card" | "device" | "challenge";
  transientToken?: string;
  referenceId?: string;
  browser?: Record<string, unknown>;
  authenticationTransactionId?: string;
  paymentId?: string;
  captureId?: string;
}

function text(value: unknown): string | undefined {
  return typeof value === "number" || typeof value === "string" ? String(value) : undefined;
}

export function cybersourceHost(
  environment: "test" | "production",
  region: "global" | "sa" = "global",
): string {
  return `${environment === "test" ? "apitest" : "api"}.${region === "sa" ? "sa." : ""}cybersource.com`;
}

export function cybersource(options: CybersourceOptions): Gateway {
  const host = cybersourceHost(options.environment, options.region);
  const fetcher = options.fetch ?? fetch;

  async function call(operation: string, method: string, path: string, payload?: unknown) {
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    const token = await signRequest(options, { method, host, path, body });
    return sendJson(fetcher, operation, `https://${host}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body,
    });
  }

  const stateOf = (payment: Payment) => payment.state as CybersourceState;
  const amountDetails = (payment: Payment, value = payment.amount) => ({
    totalAmount: toDecimal(value, payment.currency),
    currency: payment.currency,
  });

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

  function deviceInformation(state: CybersourceState, context: RequestContext) {
    const b = state.browser ?? {};
    return {
      ipAddress: context.ipAddress,
      userAgentBrowserValue: context.userAgent,
      httpAcceptBrowserValue: context.acceptHeader ?? "text/html",
      httpAcceptContent: context.acceptHeader ?? "text/html",
      httpBrowserLanguage: b.language,
      httpBrowserJavaEnabled: "N",
      httpBrowserJavaScriptEnabled: "Y",
      httpBrowserColorDepth: text(b.colorDepth),
      httpBrowserScreenHeight: text(b.screenHeight),
      httpBrowserScreenWidth: text(b.screenWidth),
      httpBrowserTimeDifference: text(b.timeZone),
    };
  }

  function mapAuthorization(payment: Payment, body: any, exchanges: Exchange[]): Step {
    switch (body.status) {
      case "AUTHORIZED":
        return {
          status: payment.capture === "auto" ? "captured" : "authorized",
          state: { paymentId: body.id },
          exchanges,
        };
      case "AUTHORIZED_PENDING_REVIEW":
        return { status: "processing", state: { paymentId: body.id }, exchanges };
      case "PENDING_AUTHENTICATION": {
        const auth = body.consumerAuthenticationInformation ?? {};
        return {
          status: "requires_action",
          state: {
            stage: "challenge",
            authenticationTransactionId: auth.authenticationTransactionId,
          },
          action: {
            type: "frame",
            visible: true,
            content: { url: auth.stepUpUrl, fields: { JWT: auth.accessToken, MD: payment.id } },
            resume: "return",
          },
          exchanges,
        };
      }
      default:
        return {
          status: "failed",
          state: body.id ? { paymentId: body.id } : undefined,
          failure: {
            code: String(
              body.errorInformation?.reason ?? body.reason ?? body.status ?? "declined",
            ).toLowerCase(),
            message: body.errorInformation?.message ?? body.message,
          },
          exchanges,
        };
    }
  }

  async function authorize(
    payment: Payment,
    extra: Record<string, unknown>,
    actionList: string[],
  ): Promise<Step> {
    const state = stateOf(payment);
    const res = await call("authorize", "POST", "/pts/v2/payments", {
      clientReferenceInformation: { code: payment.id },
      processingInformation: { capture: payment.capture === "auto", actionList },
      tokenInformation: { transientTokenJwt: state.transientToken },
      orderInformation: { amountDetails: amountDetails(payment), billTo: billTo(payment) },
      ...extra,
    });
    return mapAuthorization(payment, res.body, [res.exchange]);
  }

  async function followOn(
    path: string,
    operation: string,
    payload: unknown,
    okStatuses: string[],
  ): Promise<Outcome & { id?: string }> {
    const res = await call(operation, "POST", path, payload);
    const ok = okStatuses.includes(res.body.status);
    return {
      ok,
      id: res.body.id,
      failure: ok
        ? undefined
        : {
            code: String(
              res.body.errorInformation?.reason ?? res.body.status ?? "failed",
            ).toLowerCase(),
          },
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
      const captureContext = typeof res.body.raw === "string" ? res.body.raw : undefined;
      if (res.status >= 400 || !captureContext) {
        throw new FloosError(
          "gateway_error",
          "Cybersource did not return a capture context",
          res.body,
        );
      }
      return {
        status: "requires_action",
        state: { stage: "card" } satisfies CybersourceState,
        action: { type: "collect_card", gateway: "cybersource", data: { captureContext } },
        exchanges: [res.exchange],
      };
    },

    async advance(payment, input, context) {
      const state = stateOf(payment);

      if (state.stage === "card") {
        if (typeof input.transientToken !== "string")
          throw new FloosError("invalid_input", "transientToken is required");
        const browser =
          typeof input.browser === "object" && input.browser
            ? (input.browser as Record<string, unknown>)
            : {};
        const res = await call("setup_authentication", "POST", "/risk/v1/authentication-setups", {
          clientReferenceInformation: { code: payment.id },
          tokenInformation: { transientToken: input.transientToken },
        });
        const auth = res.body.consumerAuthenticationInformation;
        if (!auth?.deviceDataCollectionUrl || !auth.accessToken) {
          return {
            status: "failed",
            failure: { code: "authentication_unavailable" },
            exchanges: [res.exchange],
          };
        }
        return {
          status: "requires_action",
          state: {
            stage: "device",
            transientToken: input.transientToken,
            referenceId: auth.referenceId,
            browser,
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

      if (state.stage === "device") {
        return authorize(
          payment,
          {
            consumerAuthenticationInformation: {
              referenceId: state.referenceId,
              returnUrl: options.returnUrl,
              acsWindowSize: "05",
            },
            deviceInformation: deviceInformation(state, context),
          },
          ["CONSUMER_AUTHENTICATION"],
        );
      }

      if (state.stage === "challenge") {
        return authorize(
          payment,
          {
            consumerAuthenticationInformation: {
              authenticationTransactionId: state.authenticationTransactionId,
            },
          },
          ["VALIDATE_CONSUMER_AUTHENTICATION"],
        );
      }

      throw new FloosError("invalid_state", `Unexpected Cybersource stage ${String(state.stage)}`);
    },

    async capture(payment, value) {
      const { paymentId } = stateOf(payment);
      const outcome = await followOn(
        `/pts/v2/payments/${paymentId}/captures`,
        "capture",
        {
          clientReferenceInformation: { code: payment.id },
          orderInformation: { amountDetails: amountDetails(payment, value) },
        },
        ["PENDING"],
      );
      return { ...outcome, state: outcome.ok ? { captureId: outcome.id } : undefined };
    },

    refund(payment, value) {
      const { paymentId, captureId } = stateOf(payment);
      const path = captureId
        ? `/pts/v2/captures/${captureId}/refunds`
        : `/pts/v2/payments/${paymentId}/refunds`;
      return followOn(
        path,
        "refund",
        {
          clientReferenceInformation: { code: payment.id },
          orderInformation: { amountDetails: amountDetails(payment, value) },
        },
        ["PENDING"],
      );
    },

    void(payment) {
      return followOn(
        `/pts/v2/payments/${stateOf(payment).paymentId}/reversals`,
        "reversal",
        {
          clientReferenceInformation: { code: payment.id },
          reversalInformation: { amountDetails: amountDetails(payment) },
        },
        ["REVERSED"],
      );
    },

    async retrieve(payment) {
      const { paymentId } = stateOf(payment);
      if (!paymentId) {
        if (payment.status === "requires_action")
          return { status: "requires_action", action: payment.action };
        return {
          status: payment.status,
          failure: { code: "status_unknown", message: "Check the Business Center" },
        };
      }
      const res = await call("retrieve", "GET", `/tss/v2/transactions/${paymentId}`);
      const reasonCode = String(res.body.applicationInformation?.reasonCode ?? "");
      if (reasonCode === "100") {
        const status =
          payment.status === "processing"
            ? payment.capture === "auto"
              ? "captured"
              : "authorized"
            : payment.status;
        return { status, exchanges: [res.exchange] };
      }
      return {
        status: "failed",
        failure: { code: `reason_${reasonCode || "unknown"}` },
        exchanges: [res.exchange],
      };
    },
  };
}
