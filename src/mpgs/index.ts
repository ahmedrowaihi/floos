import { readBrowser } from "../core/browser.ts";
import type { BrowserInfo } from "../core/browser.ts";
import { FloosError } from "../core/errors.ts";
import { sendJson } from "../core/http.ts";
import { field, list, num, oneOf, text, toJson } from "../core/json.ts";
import { fromDecimal, minorUnits, toDecimal } from "../core/money.ts";
import { approved } from "../core/step.ts";
import type {
  Exchange,
  Gateway,
  Json,
  JsonObject,
  Outcome,
  Payment,
  PaymentStatus,
  RequestContext,
  Step,
} from "../core/types.ts";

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

const stages = ["card", "authenticate", "challenge"] as const;

type MpgsState = {
  sessionId?: string;
  stage?: (typeof stages)[number];
  attempt: number;
  authTransactionId?: string;
  payTransactionId?: string;
  browser: BrowserInfo;
};

/** The fields floos reads from an MPGS transaction or authentication response. */
type MpgsResult = {
  result?: string;
  gatewayCode?: string;
  recommendation?: string;
  errorCause?: string;
  explanation?: string;
  order: MpgsOrder;
  transactionId?: string;
  transactionType?: string;
  authenticationStatus?: string;
  redirectHtml?: string;
};

type MpgsOrder = { id?: string; amount?: number; currency?: string };

const chargeOperations: Record<Payment["capture"], string> = { auto: "PAY", manual: "AUTHORIZE" };

export function mpgs(options: MpgsOptions): Gateway {
  if (!options.baseUrl.startsWith("https://")) {
    throw new FloosError("invalid_input", "MPGS baseUrl must use https");
  }
  const version = options.apiVersion ?? "100";
  const fetcher = options.fetch ?? fetch;
  const api = `${options.baseUrl}/api/rest/version/${version}/merchant/${options.merchantId}`;
  const authorization = `Basic ${btoa(`merchant.${options.merchantId}:${options.password}`)}`;

  function call(operation: string, method: string, path: string, payload?: unknown) {
    return sendJson(fetcher, operation, api + path, {
      method,
      headers: { authorization, "content-type": "application/json" },
      payload,
    });
  }

  async function pay(payment: Payment, exchanges: Array<Exchange>): Promise<Step> {
    const state = stateOf(payment);
    const payTransactionId = `pay-${state.attempt}`;
    const res = await call("pay", "PUT", transaction(payment, payTransactionId), {
      apiOperation: chargeOperations[payment.capture],
      authentication: { transactionId: state.authTransactionId },
      order: { amount: amount(payment), currency: payment.currency, reference: payment.orderId },
      session: { id: state.sessionId },
      sourceOfFunds: { type: "CARD" },
      transaction: { reference: payment.orderId },
    });
    const step = chargeStep(payment, readResult(res.body));
    step.state = { payTransactionId };
    step.exchanges = exchanges.concat(res.exchange);
    return step;
  }

  async function initiate(payment: Payment, input: JsonObject, context: RequestContext): Promise<Step> {
    const state = stateOf(payment);
    const attempt = state.attempt + 1;
    const authTransactionId = `auth-${attempt}`;
    const res = await call("initiate_authentication", "PUT", transaction(payment, authTransactionId), {
      apiOperation: "INITIATE_AUTHENTICATION",
      authentication: { channel: "PAYER_BROWSER", purpose: "PAYMENT_TRANSACTION" },
      order: { currency: payment.currency },
      session: { id: state.sessionId },
    });
    const result = readResult(res.body);
    const available =
      result.result === "SUCCESS" &&
      result.recommendation === "PROCEED" &&
      result.authenticationStatus === "AUTHENTICATION_AVAILABLE";
    if (!available) {
      return {
        status: "failed",
        failure: { code: "authentication_unavailable", message: result.explanation },
        exchanges: [res.exchange],
      };
    }

    const next = {
      attempt,
      authTransactionId,
      browser: readBrowser(field(input, "browser")),
      stage: "authenticate",
    } satisfies Partial<MpgsState>;
    if (result.redirectHtml) {
      return {
        status: "requires_action",
        state: next,
        action: { type: "frame", visible: false, content: { html: result.redirectHtml }, resume: "now" },
        exchanges: [res.exchange],
      };
    }
    const advanced = Object.assign({}, payment, { state: Object.assign({}, payment.state, next) });
    const step = await authenticate(advanced, context, [res.exchange]);
    step.state = Object.assign({}, next, step.state);
    return step;
  }

  async function authenticate(
    payment: Payment,
    context: RequestContext,
    exchanges: Array<Exchange> = [],
  ): Promise<Step> {
    const state = stateOf(payment);
    const { browser } = state;
    const res = await call("authenticate_payer", "PUT", authTransaction(payment), {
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
    const result = readResult(res.body);
    const all = exchanges.concat(res.exchange);
    const proceed = result.recommendation === "PROCEED";

    if (proceed && result.result === "SUCCESS" && authenticated(result.authenticationStatus)) {
      return pay(payment, all);
    }
    if (proceed && result.result === "PENDING" && result.redirectHtml) {
      return {
        status: "requires_action",
        state: { stage: "challenge" },
        action: { type: "frame", visible: true, content: { html: result.redirectHtml }, resume: "return" },
        exchanges: all,
      };
    }
    return { status: "failed", failure: { code: "authentication_failed" }, exchanges: all };
  }

  /** The bank posted the challenge result to the return page; read it from MPGS rather than trusting the browser. */
  async function verifyChallenge(payment: Payment): Promise<Step> {
    const res = await call("retrieve_authentication", "GET", authTransaction(payment));
    const result = readResult(res.body);
    if (!matchesOrder(payment, result.order) || !authenticated(result.authenticationStatus)) {
      return { status: "failed", failure: { code: "authentication_failed" }, exchanges: [res.exchange] };
    }
    return pay(payment, [res.exchange]);
  }

  async function followOn(payment: Payment, operation: string, body: JsonObject): Promise<Outcome> {
    // The claim gives every attempt a new version, so a retry after recovery never reuses an id.
    const payload = Object.assign({ apiOperation: operation.toUpperCase() }, body);
    const res = await call(operation, "PUT", transaction(payment, `${operation}-${payment.version}`), payload);
    const result = readResult(res.body);
    const ok = result.result === "SUCCESS";
    if (!ok && result.result !== "FAILURE" && result.result !== "ERROR") {
      // PENDING, UNKNOWN or no answer: the bank may have done it, so `sync` must read the order.
      throw new FloosError("gateway_error", `MPGS ${operation} result is unknown`, res.body);
    }
    const outcome: Outcome = { ok, exchanges: [res.exchange] };
    if (!ok) {
      outcome.failure = { code: failureCode(result, "failed") };
    }
    return outcome;
  }

  return {
    name: "mpgs",

    async start(payment) {
      const session = await call("create_session", "POST", "/session", {
        session: { authenticationLimit: 25 },
      });
      const sessionId = text(session.body, "session", "id");
      if (!sessionId) {
        throw new FloosError("gateway_error", "MPGS did not return a session id", session.body);
      }
      const update = await call("update_session", "PUT", `/session/${sessionId}`, {
        order: { amount: amount(payment), currency: payment.currency, id: payment.id },
      });
      if (update.status >= 400) {
        throw new FloosError("gateway_error", "MPGS session update failed", update.body);
      }
      const state: MpgsState = { sessionId, stage: "card", attempt: 0, browser: {} };
      return {
        status: "requires_action",
        state,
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
      const { stage } = stateOf(payment);
      if (stage === "card") {
        return initiate(payment, input, context);
      }
      if (stage === "authenticate") {
        return authenticate(payment, context);
      }
      if (stage === "challenge") {
        return verifyChallenge(payment);
      }
      throw new FloosError("invalid_state", `Payment ${payment.id} has no MPGS session`);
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
      const res = await call("retrieve_order", "GET", `/order/${encodeURIComponent(payment.id)}`);
      const exchanges = [res.exchange];
      if (res.status >= 400 && res.status !== 404) {
        throw new FloosError("gateway_error", "MPGS order lookup failed", res.body);
      }

      let order = res.body;
      if (res.status === 404) {
        order = {};
      }
      const transactions = list(order, "transaction").map((entry) => readResult(entry));
      const charge = transactions.findLast(
        (t) => t.transactionType === "PAYMENT" || t.transactionType === "AUTHORIZATION",
      );
      if (!charge && payment.action) {
        return { status: "requires_action", action: payment.action, exchanges };
      }
      if (!charge) {
        return { status: "failed", failure: { code: "not_found" }, exchanges };
      }

      const orderSummary = { id: text(order, "id"), amount: num(order, "amount"), currency: text(order, "currency") };
      const charged = chargeStep(payment, Object.assign({}, charge, { order: orderSummary }));
      const state = { payTransactionId: charge.transactionId };
      if (transactions.some((t) => t !== charge && (t.result === "PENDING" || t.result === "UNKNOWN"))) {
        return { status: "processing", state, exchanges };
      }
      if (charged.status !== "captured" && charged.status !== "authorized") {
        charged.state = state;
        charged.exchanges = exchanges;
        return charged;
      }

      const capturedAmount = fromDecimal(String(num(order, "totalCapturedAmount") ?? 0), payment.currency);
      const refundedAmount = fromDecimal(String(num(order, "totalRefundedAmount") ?? 0), payment.currency);
      const voided = transactions.some((t) => t.result === "SUCCESS" && (t.transactionType ?? "").startsWith("VOID"));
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

function stateOf(payment: Payment): MpgsState {
  const { state } = payment;
  return {
    sessionId: text(state, "sessionId"),
    stage: oneOf(field(state, "stage"), stages),
    attempt: num(state, "attempt") ?? 0,
    authTransactionId: text(state, "authTransactionId"),
    payTransactionId: text(state, "payTransactionId"),
    browser: readBrowser(field(state, "browser")),
  };
}

function readResult(body: Json | undefined): MpgsResult {
  return {
    result: text(body, "result"),
    gatewayCode: text(body, "response", "gatewayCode"),
    recommendation: text(body, "response", "gatewayRecommendation"),
    errorCause: text(body, "error", "cause"),
    explanation: text(body, "error", "explanation"),
    order: {
      id: text(body, "order", "id"),
      amount: num(body, "order", "amount"),
      currency: text(body, "order", "currency"),
    },
    transactionId: text(body, "transaction", "id"),
    transactionType: text(body, "transaction", "type"),
    authenticationStatus: text(body, "transaction", "authenticationStatus"),
    redirectHtml: text(body, "authentication", "redirect", "html"),
  };
}

function amount(payment: Payment, value: number = payment.amount): string {
  return toDecimal(value, payment.currency);
}

function transaction(payment: Payment, id: string): string {
  return `/order/${encodeURIComponent(payment.id)}/transaction/${encodeURIComponent(id)}`;
}

function authTransaction(payment: Payment): string {
  const { authTransactionId } = stateOf(payment);
  if (!authTransactionId) {
    throw new FloosError("invalid_state", `Payment ${payment.id} has not started authentication`);
  }
  return transaction(payment, authTransactionId);
}

function authenticated(status: string | undefined): boolean {
  return status === "AUTHENTICATION_SUCCESSFUL" || status === "AUTHENTICATION_ATTEMPTED";
}

function matchesOrder(payment: Payment, order: MpgsOrder): boolean {
  return (
    order.id === payment.id &&
    order.currency === payment.currency &&
    order.amount?.toFixed(minorUnits(payment.currency)) === amount(payment)
  );
}

function chargeStep(payment: Payment, result: MpgsResult): Step {
  if (result.result === "PENDING" || result.gatewayCode === "PENDING") {
    return { status: "processing" };
  }
  if (result.result !== "SUCCESS" || result.gatewayCode !== "APPROVED") {
    return { status: "failed", failure: { code: failureCode(result, "declined"), message: result.explanation } };
  }
  if (!matchesOrder(payment, result.order)) {
    return { status: "failed", failure: { code: "order_mismatch" } };
  }
  return approved(payment);
}

function settledStatus(captured: number, refunded: number, voided: boolean): PaymentStatus {
  if (voided) {
    return "voided";
  }
  if (refunded > 0 && refunded >= captured) {
    return "refunded";
  }
  if (refunded > 0) {
    return "partially_refunded";
  }
  if (captured > 0) {
    return "captured";
  }
  return "authorized";
}

function failureCode(result: MpgsResult, fallback: string): string {
  return (result.gatewayCode ?? result.errorCause ?? fallback).toLowerCase();
}

export interface MpgsNotification {
  paymentId: string;
  transactionId?: string;
  notificationId?: string;
  body: Json | undefined;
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
  const body = toJson(await request.json());
  const paymentId = text(body, "order", "id");
  if (!paymentId) {
    throw new FloosError("invalid_input", "MPGS notification has no order id");
  }
  return {
    paymentId,
    transactionId: text(body, "transaction", "id"),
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
