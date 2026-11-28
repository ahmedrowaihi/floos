import { FloosError } from "../core/errors.ts";
import { sendJson } from "../core/http.ts";
import { minorUnits, toDecimal } from "../core/money.ts";
import type { Exchange, Gateway, Outcome, Payment, RequestContext, Step } from "../core/types.ts";

export interface MpgsOptions {
  merchantId: string;
  /** API password from the bank's Merchant Administration portal. */
  password: string;
  /** Your bank's gateway host, e.g. `https://test-gateway.mastercard.com`. */
  baseUrl: string;
  /** Your page that answers the bank's 3-D Secure redirect with `returnPage()`. */
  returnUrl: string;
  apiVersion?: string;
  fetch?: typeof fetch;
}

interface MpgsState {
  sessionId?: string;
  stage?: "card" | "authenticate" | "challenge";
  attempt?: number;
  authTransactionId?: string;
  payTransactionId?: string;
  browser?: Record<string, unknown>;
  followOns?: number;
}

export function mpgs(options: MpgsOptions): Gateway {
  const version = options.apiVersion ?? "100";
  const fetcher = options.fetch ?? fetch;
  const api = `${options.baseUrl}/api/rest/version/${version}/merchant/${options.merchantId}`;
  const authorization = `Basic ${btoa(`merchant.${options.merchantId}:${options.password}`)}`;

  function call(operation: string, method: string, path: string, body?: unknown) {
    return sendJson(fetcher, operation, api + path, {
      method,
      headers: { authorization, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  const stateOf = (payment: Payment) => payment.state as MpgsState;
  const amount = (payment: Payment, value = payment.amount) => toDecimal(value, payment.currency);
  const transactionPath = (payment: Payment, transactionId: string) =>
    `/order/${encodeURIComponent(payment.id)}/transaction/${encodeURIComponent(transactionId)}`;

  function matchesOrder(payment: Payment, body: any): boolean {
    return (
      body.order?.id === payment.id &&
      body.order?.currency === payment.currency &&
      Number(body.order?.amount).toFixed(minorUnits(payment.currency)) === amount(payment)
    );
  }

  function failed(code: string, exchanges: Exchange[], message?: string): Step {
    return { status: "failed", failure: { code, message }, exchanges };
  }

  async function pay(payment: Payment, exchanges: Exchange[]): Promise<Step> {
    const state = stateOf(payment);
    const payTransactionId = `pay-${state.attempt}`;
    const res = await call("pay", "PUT", transactionPath(payment, payTransactionId), {
      apiOperation: payment.capture === "auto" ? "PAY" : "AUTHORIZE",
      authentication: { transactionId: state.authTransactionId },
      order: { amount: amount(payment), currency: payment.currency, reference: payment.orderId },
      session: { id: state.sessionId },
      sourceOfFunds: { type: "CARD" },
      transaction: { reference: payment.orderId },
    });
    exchanges.push(res.exchange);
    return { ...mapPayment(payment, res.body), state: { payTransactionId }, exchanges };
  }

  function mapPayment(payment: Payment, body: any): Step {
    if (body.result === "SUCCESS" && body.response?.gatewayCode === "APPROVED") {
      if (!matchesOrder(payment, body))
        return { status: "failed", failure: { code: "order_mismatch" } };
      return { status: payment.capture === "auto" ? "captured" : "authorized" };
    }
    if (body.result === "PENDING" || body.response?.gatewayCode === "PENDING")
      return { status: "processing" };
    const code = String(
      body.response?.gatewayCode ?? body.error?.cause ?? "declined",
    ).toLowerCase();
    return { status: "failed", failure: { code, message: body.error?.explanation } };
  }

  async function authenticate(
    payment: Payment,
    context: RequestContext,
    exchanges: Exchange[],
  ): Promise<Step> {
    const state = stateOf(payment);
    const browser = state.browser ?? {};
    const res = await call(
      "authenticate_payer",
      "PUT",
      transactionPath(payment, state.authTransactionId!),
      {
        apiOperation: "AUTHENTICATE_PAYER",
        authentication: { redirectResponseUrl: options.returnUrl },
        device: {
          browser: context.userAgent,
          browserDetails: {
            "3DSecureChallengeWindowSize": "FULL_SCREEN",
            acceptHeaders: context.acceptHeader ?? "text/html",
            colorDepth: browser.colorDepth,
            javaEnabled: false,
            language: browser.language,
            screenHeight: browser.screenHeight,
            screenWidth: browser.screenWidth,
            timeZone: browser.timeZone,
          },
          ipAddress: context.ipAddress,
        },
        order: { amount: amount(payment), currency: payment.currency },
        session: { id: state.sessionId },
      },
    );
    exchanges.push(res.exchange);
    const body = res.body;
    const status = body.transaction?.authenticationStatus;
    if (body.response?.gatewayRecommendation !== "PROCEED")
      return failed("authentication_failed", exchanges);
    if (
      body.result === "PENDING" &&
      status === "AUTHENTICATION_PENDING" &&
      body.authentication?.redirect?.html
    ) {
      return {
        status: "requires_action",
        state: { stage: "challenge" },
        action: {
          type: "frame",
          visible: true,
          content: { html: body.authentication.redirect.html },
          resume: "return",
        },
        exchanges,
      };
    }
    if (
      body.result === "SUCCESS" &&
      (status === "AUTHENTICATION_SUCCESSFUL" || status === "AUTHENTICATION_ATTEMPTED")
    ) {
      return pay(payment, exchanges);
    }
    return failed("authentication_failed", exchanges);
  }

  async function followOn(
    payment: Payment,
    operation: string,
    body: Record<string, unknown>,
  ): Promise<Outcome> {
    const followOns = (stateOf(payment).followOns ?? 0) + 1;
    const res = await call(
      operation,
      "PUT",
      transactionPath(payment, `${operation}-${followOns}`),
      {
        apiOperation: operation.toUpperCase(),
        ...body,
      },
    );
    const ok = res.body.result === "SUCCESS";
    return {
      ok,
      state: { followOns },
      failure: ok
        ? undefined
        : {
            code: String(
              res.body.response?.gatewayCode ?? res.body.error?.cause ?? "failed",
            ).toLowerCase(),
          },
      exchanges: [res.exchange],
    };
  }

  return {
    name: "mpgs",

    async start(payment) {
      const exchanges: Exchange[] = [];
      const session = await call("create_session", "POST", "/session", {
        session: { authenticationLimit: 25 },
      });
      exchanges.push(session.exchange);
      const sessionId = session.body.session?.id;
      if (!sessionId)
        throw new FloosError("gateway_error", "MPGS did not return a session id", session.body);
      const update = await call("update_session", "PUT", `/session/${sessionId}`, {
        order: { amount: amount(payment), currency: payment.currency, id: payment.id },
      });
      exchanges.push(update.exchange);
      if (update.status >= 400)
        throw new FloosError("gateway_error", "MPGS session update failed", update.body);
      return {
        status: "requires_action",
        state: { sessionId, stage: "card", attempt: 0 } satisfies MpgsState,
        action: {
          type: "collect_card",
          gateway: "mpgs",
          data: {
            sessionId,
            scriptUrl: `${options.baseUrl}/form/version/${version}/merchant/${options.merchantId}/session.js`,
          },
        },
        exchanges,
      };
    },

    async advance(payment, input, context) {
      const state = stateOf(payment);
      const exchanges: Exchange[] = [];

      if (state.stage === "card") {
        const attempt = (state.attempt ?? 0) + 1;
        const authTransactionId = `auth-${attempt}`;
        const browser =
          typeof input.browser === "object" && input.browser
            ? (input.browser as Record<string, unknown>)
            : {};
        const res = await call(
          "initiate_authentication",
          "PUT",
          transactionPath(payment, authTransactionId),
          {
            apiOperation: "INITIATE_AUTHENTICATION",
            authentication: { channel: "PAYER_BROWSER", purpose: "PAYMENT_TRANSACTION" },
            order: { currency: payment.currency },
            session: { id: state.sessionId },
          },
        );
        exchanges.push(res.exchange);
        const body = res.body;
        if (
          body.result !== "SUCCESS" ||
          body.response?.gatewayRecommendation !== "PROCEED" ||
          body.transaction?.authenticationStatus !== "AUTHENTICATION_AVAILABLE"
        ) {
          return failed("authentication_unavailable", exchanges, body.error?.explanation);
        }
        const next: Payment = {
          ...payment,
          state: { ...state, attempt, authTransactionId, browser, stage: "authenticate" },
        };
        const methodHtml = body.authentication?.redirect?.html;
        if (methodHtml) {
          return {
            status: "requires_action",
            state: next.state,
            action: { type: "frame", visible: false, content: { html: methodHtml }, resume: "now" },
            exchanges,
          };
        }
        const step = await authenticate(next, context, exchanges);
        return { ...step, state: { ...next.state, ...step.state } };
      }

      if (state.stage === "authenticate") return authenticate(payment, context, exchanges);

      if (state.stage === "challenge") {
        const res = await call(
          "retrieve_authentication",
          "GET",
          transactionPath(payment, state.authTransactionId!),
        );
        exchanges.push(res.exchange);
        const status = res.body.transaction?.authenticationStatus;
        if (!matchesOrder(payment, res.body)) return failed("order_mismatch", exchanges);
        if (status !== "AUTHENTICATION_SUCCESSFUL" && status !== "AUTHENTICATION_ATTEMPTED") {
          return failed("authentication_failed", exchanges);
        }
        return pay(payment, exchanges);
      }

      throw new FloosError("invalid_state", `Unexpected MPGS stage ${String(state.stage)}`);
    },

    capture(payment, value) {
      return followOn(payment, "capture", {
        transaction: { amount: amount(payment, value), currency: payment.currency },
      });
    },

    refund(payment, value) {
      return followOn(payment, "refund", {
        transaction: { amount: amount(payment, value), currency: payment.currency },
      });
    },

    void(payment) {
      return followOn(payment, "void", {
        transaction: { targetTransactionId: stateOf(payment).payTransactionId },
      });
    },

    async retrieve(payment) {
      const res = await call("retrieve_order", "GET", `/order/${encodeURIComponent(payment.id)}`);
      const transactions: any[] = Array.isArray(res.body.transaction) ? res.body.transaction : [];
      const charge = transactions.findLast(
        (t) => t.transaction?.type === "PAYMENT" || t.transaction?.type === "AUTHORIZATION",
      );
      if (!charge) {
        if (payment.action)
          return { status: "requires_action", action: payment.action, exchanges: [res.exchange] };
        return { status: payment.status, exchanges: [res.exchange] };
      }
      const step = mapPayment(payment, { ...charge, order: charge.order ?? res.body });
      return {
        ...step,
        state: { payTransactionId: charge.transaction.id },
        exchanges: [res.exchange],
      };
    },
  };
}

export interface MpgsNotification {
  paymentId: string;
  transactionId?: string;
  notificationId?: string;
  body: unknown;
}

/**
 * Verifies and parses an MPGS webhook. MPGS doesn't guarantee delivery, so treat it as a hint:
 * call `payments.sync(paymentId)` to read the real status.
 */
export async function parseMpgsWebhook(
  request: Request,
  secret: string,
): Promise<MpgsNotification> {
  if (!timingSafeEqual(request.headers.get("x-notification-secret") ?? "", secret)) {
    throw new FloosError("invalid_input", "Invalid MPGS notification secret");
  }
  const body: any = await request.json();
  if (typeof body?.order?.id !== "string")
    throw new FloosError("invalid_input", "MPGS notification has no order id");
  return {
    paymentId: body.order.id,
    transactionId: body.transaction?.id,
    notificationId: request.headers.get("x-notification-id") ?? undefined,
    body,
  };
}

function timingSafeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++)
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}
