import { FloosError } from "../core/errors.ts";
import { sendJson } from "../core/http.ts";
import { fromDecimal, minorUnits, toDecimal } from "../core/money.ts";
import type { Exchange, Gateway, Outcome, Payment, PaymentStatus, RequestContext, Step } from "../core/types.ts";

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
  sessionId: string;
  stage: "card" | "authenticate" | "challenge";
  attempt: number;
  followOns: number;
  authTransactionId?: string;
  payTransactionId?: string;
  browser?: Record<string, unknown>;
}

/** The fields floos reads from MPGS transaction and session responses. */
interface MpgsResponse {
  result?: string;
  response?: { gatewayCode?: string; gatewayRecommendation?: string };
  error?: { cause?: string; explanation?: string };
  order?: { id?: string; amount?: number; currency?: string };
  transaction?: { id?: string; type?: string; authenticationStatus?: string };
  authentication?: { redirect?: { html?: string } };
  session?: { id?: string };
}

interface MpgsOrder {
  id?: string;
  amount?: number;
  currency?: string;
  totalCapturedAmount?: number;
  totalRefundedAmount?: number;
  transaction?: Array<MpgsResponse>;
}

const authenticated = (status?: string) =>
  status === "AUTHENTICATION_SUCCESSFUL" || status === "AUTHENTICATION_ATTEMPTED";

export function mpgs(options: MpgsOptions): Gateway {
  if (!options.baseUrl.startsWith("https://")) {
    throw new FloosError("invalid_input", "MPGS baseUrl must use https");
  }
  const version = options.apiVersion ?? "100";
  const fetcher = options.fetch ?? fetch;
  const api = `${options.baseUrl}/api/rest/version/${version}/merchant/${options.merchantId}`;
  const authorization = `Basic ${btoa(`merchant.${options.merchantId}:${options.password}`)}`;

  function call<T = MpgsResponse>(operation: string, method: string, path: string, payload?: unknown) {
    return sendJson<T>(fetcher, operation, api + path, {
      method,
      headers: { authorization, "content-type": "application/json" },
      payload,
    });
  }

  const stateOf = (payment: Payment) => payment.state as unknown as MpgsState;
  const amount = (payment: Payment, value = payment.amount) => toDecimal(value, payment.currency);
  const transaction = (payment: Payment, id: string) =>
    `/order/${encodeURIComponent(payment.id)}/transaction/${encodeURIComponent(id)}`;

  function matchesOrder(payment: Payment, order: MpgsResponse["order"]): boolean {
    return (
      order?.id === payment.id &&
      order.currency === payment.currency &&
      Number(order.amount).toFixed(minorUnits(payment.currency)) === amount(payment)
    );
  }

  function chargeStep(payment: Payment, body: MpgsResponse): Step {
    if (body.result === "PENDING" || body.response?.gatewayCode === "PENDING") {
      return { status: "processing" };
    }
    if (body.result !== "SUCCESS" || body.response?.gatewayCode !== "APPROVED") {
      return {
        status: "failed",
        failure: { code: failureCode(body, "declined"), message: body.error?.explanation },
      };
    }
    if (!matchesOrder(payment, body.order)) {
      return { status: "failed", failure: { code: "order_mismatch" } };
    }
    return payment.capture === "auto"
      ? { status: "captured", capturedAmount: payment.amount }
      : { status: "authorized" };
  }

  async function pay(payment: Payment, exchanges: Array<Exchange>): Promise<Step> {
    const state = stateOf(payment);
    const payTransactionId = `pay-${state.attempt}`;
    const res = await call("pay", "PUT", transaction(payment, payTransactionId), {
      apiOperation: payment.capture === "auto" ? "PAY" : "AUTHORIZE",
      authentication: { transactionId: state.authTransactionId },
      order: { amount: amount(payment), currency: payment.currency, reference: payment.orderId },
      session: { id: state.sessionId },
      sourceOfFunds: { type: "CARD" },
      transaction: { reference: payment.orderId },
    });
    return {
      ...chargeStep(payment, res.body),
      state: { payTransactionId },
      exchanges: [...exchanges, res.exchange],
    };
  }

  async function initiate(payment: Payment, input: Record<string, unknown>, context: RequestContext): Promise<Step> {
    const state = stateOf(payment);
    const attempt = state.attempt + 1;
    const authTransactionId = `auth-${attempt}`;
    const res = await call("initiate_authentication", "PUT", transaction(payment, authTransactionId), {
      apiOperation: "INITIATE_AUTHENTICATION",
      authentication: { channel: "PAYER_BROWSER", purpose: "PAYMENT_TRANSACTION" },
      order: { currency: payment.currency },
      session: { id: state.sessionId },
    });
    const body = res.body;
    const available =
      body.result === "SUCCESS" &&
      body.response?.gatewayRecommendation === "PROCEED" &&
      body.transaction?.authenticationStatus === "AUTHENTICATION_AVAILABLE";
    if (!available) {
      return {
        status: "failed",
        failure: { code: "authentication_unavailable", message: body.error?.explanation },
        exchanges: [res.exchange],
      };
    }

    const next = {
      attempt,
      authTransactionId,
      browser: (input.browser ?? {}) as Record<string, unknown>,
      stage: "authenticate",
    };
    const methodHtml = body.authentication?.redirect?.html;
    if (methodHtml) {
      return {
        status: "requires_action",
        state: next,
        action: { type: "frame", visible: false, content: { html: methodHtml }, resume: "now" },
        exchanges: [res.exchange],
      };
    }
    const step = await authenticate({ ...payment, state: { ...payment.state, ...next } }, context, [res.exchange]);
    return { ...step, state: { ...next, ...step.state } };
  }

  async function authenticate(
    payment: Payment,
    context: RequestContext,
    exchanges: Array<Exchange> = [],
  ): Promise<Step> {
    const state = stateOf(payment);
    const browser = state.browser ?? {};
    const res = await call("authenticate_payer", "PUT", transaction(payment, state.authTransactionId!), {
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
    });
    const body = res.body;
    const all = [...exchanges, res.exchange];
    const proceed = body.response?.gatewayRecommendation === "PROCEED";
    const challengeHtml = body.authentication?.redirect?.html;

    if (proceed && body.result === "SUCCESS" && authenticated(body.transaction?.authenticationStatus)) {
      return pay(payment, all);
    }
    if (proceed && body.result === "PENDING" && challengeHtml) {
      return {
        status: "requires_action",
        state: { stage: "challenge" },
        action: {
          type: "frame",
          visible: true,
          content: { html: challengeHtml },
          resume: "return",
        },
        exchanges: all,
      };
    }
    return { status: "failed", failure: { code: "authentication_failed" }, exchanges: all };
  }

  /** The bank posted the challenge result to the return page; read it from MPGS rather than trusting the browser. */
  async function verifyChallenge(payment: Payment): Promise<Step> {
    const res = await call("retrieve_authentication", "GET", transaction(payment, stateOf(payment).authTransactionId!));
    const ok = matchesOrder(payment, res.body.order) && authenticated(res.body.transaction?.authenticationStatus);
    return ok
      ? pay(payment, [res.exchange])
      : { status: "failed", failure: { code: "authentication_failed" }, exchanges: [res.exchange] };
  }

  async function followOn(payment: Payment, operation: string, body: Record<string, unknown>): Promise<Outcome> {
    const followOns = stateOf(payment).followOns + 1;
    const res = await call(operation, "PUT", transaction(payment, `${operation}-${followOns}`), {
      apiOperation: operation.toUpperCase(),
      ...body,
    });
    const ok = res.body.result === "SUCCESS";
    return {
      ok,
      state: { followOns },
      failure: ok ? undefined : { code: failureCode(res.body, "failed") },
      exchanges: [res.exchange],
    };
  }

  return {
    name: "mpgs",

    async start(payment) {
      const session = await call("create_session", "POST", "/session", {
        session: { authenticationLimit: 25 },
      });
      const sessionId = session.body.session?.id;
      if (!sessionId) {
        throw new FloosError("gateway_error", "MPGS did not return a session id", session.body);
      }
      const update = await call("update_session", "PUT", `/session/${sessionId}`, {
        order: { amount: amount(payment), currency: payment.currency, id: payment.id },
      });
      if (update.status >= 400) {
        throw new FloosError("gateway_error", "MPGS session update failed", update.body);
      }
      const state: MpgsState = { sessionId, stage: "card", attempt: 0, followOns: 0 };
      return {
        status: "requires_action",
        state: { ...state },
        action: {
          type: "collect_card",
          gateway: "mpgs",
          data: {
            sessionId,
            scriptUrl: `${options.baseUrl}/form/version/${version}/merchant/${options.merchantId}/session.js`,
          },
        },
        exchanges: [session.exchange, update.exchange],
      };
    },

    advance(payment, input, context) {
      const stage = stateOf(payment).stage;
      if (stage === "card") {
        return initiate(payment, input, context);
      }
      if (stage === "authenticate") {
        return authenticate(payment, context);
      }
      return verifyChallenge(payment);
    },

    capture: (payment, value) =>
      followOn(payment, "capture", {
        transaction: { amount: amount(payment, value), currency: payment.currency },
      }),

    refund: (payment, value) =>
      followOn(payment, "refund", {
        transaction: { amount: amount(payment, value), currency: payment.currency },
      }),

    void: (payment) =>
      followOn(payment, "void", {
        transaction: { targetTransactionId: stateOf(payment).payTransactionId },
      }),

    async retrieve(payment) {
      const res = await call<MpgsOrder>("retrieve_order", "GET", `/order/${encodeURIComponent(payment.id)}`);
      const exchanges = [res.exchange];
      if (res.status >= 400 && res.status !== 404) {
        throw new FloosError("gateway_error", "MPGS order lookup failed", res.body);
      }

      const order = res.status === 404 ? {} : res.body;
      const transactions = order.transaction ?? [];
      const charge = transactions.findLast(
        (t) => t.transaction?.type === "PAYMENT" || t.transaction?.type === "AUTHORIZATION",
      );
      if (!charge) {
        return payment.action
          ? { status: "requires_action", action: payment.action, exchanges }
          : { status: "failed", failure: { code: "not_found" }, exchanges };
      }

      const charged = chargeStep(payment, {
        ...charge,
        order: { id: order.id, amount: order.amount, currency: order.currency },
      });
      const state = { payTransactionId: charge.transaction?.id };
      if (charged.status !== "captured" && charged.status !== "authorized") {
        return { ...charged, state, exchanges };
      }

      const capturedAmount = fromDecimal(String(order.totalCapturedAmount ?? 0), payment.currency);
      const refundedAmount = fromDecimal(String(order.totalRefundedAmount ?? 0), payment.currency);
      const voided = transactions.some((t) => t.result === "SUCCESS" && String(t.transaction?.type).startsWith("VOID"));
      return {
        status: settledStatus(capturedAmount, refundedAmount, voided),
        capturedAmount,
        refundedAmount,
        state,
        exchanges,
      };
    },
  };
}

function settledStatus(captured: number, refunded: number, voided: boolean): PaymentStatus {
  if (voided) {
    return "voided";
  }
  if (refunded > 0) {
    return refunded >= captured ? "refunded" : "partially_refunded";
  }
  return captured > 0 ? "captured" : "authorized";
}

function failureCode(body: MpgsResponse, fallback: string): string {
  return String(body.response?.gatewayCode ?? body.error?.cause ?? fallback).toLowerCase();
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
export async function parseMpgsWebhook(request: Request, secret: string): Promise<MpgsNotification> {
  if (!secret) {
    throw new FloosError("invalid_input", "MPGS notification secret is not configured");
  }
  if (!timingSafeEqual(request.headers.get("x-notification-secret") ?? "", secret)) {
    throw new FloosError("invalid_input", "Invalid MPGS notification secret");
  }
  const body = (await request.json()) as MpgsResponse;
  if (typeof body?.order?.id !== "string") {
    throw new FloosError("invalid_input", "MPGS notification has no order id");
  }
  return {
    paymentId: body.order.id,
    transactionId: body.transaction?.id,
    notificationId: request.headers.get("x-notification-id") ?? undefined,
    body,
  };
}

function timingSafeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}
