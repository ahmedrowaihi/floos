import { FloosError } from "./errors.ts";
import { assertAmount } from "./money.ts";
import type {
  CaptureMode,
  Customer,
  Exchange,
  Failure,
  Gateway,
  NextAction,
  Outcome,
  Payment,
  PaymentStatus,
  RequestContext,
  Step,
  Store,
} from "./types.ts";

export interface PaymentsOptions {
  gateway: Gateway;
  store: Store;
  now?: () => Date;
  createId?: () => string;
}

export interface CreatePaymentInput {
  orderId: string;
  /** Integer amount in minor units (halalas for SAR, fils for KWD). */
  amount: number;
  currency: string;
  capture?: CaptureMode;
  customer?: Customer;
}

/** The part of a payment that is safe to send to the browser. */
export interface ClientPayment {
  id: string;
  status: PaymentStatus;
  amount: number;
  currency: string;
  action?: NextAction;
  failure?: Failure;
}

export interface Payments {
  create(input: CreatePaymentInput): Promise<Payment>;
  get(id: string): Promise<Payment>;
  /** Continues a payment that `requires_action` with what the browser sent back. */
  advance(id: string, input: Record<string, unknown>, context?: RequestContext): Promise<Payment>;
  capture(id: string, amount?: number): Promise<Payment>;
  refund(id: string, amount?: number): Promise<Payment>;
  void(id: string): Promise<Payment>;
  /** Re-reads the status from the gateway. Use after a timeout, a crash or a webhook. */
  sync(id: string): Promise<Payment>;
}

const MAX_EXCHANGES = 50;

export function createPayments(options: PaymentsOptions): Payments {
  const { gateway, store } = options;
  const now = options.now ?? (() => new Date());
  const createId = options.createId ?? (() => `pay_${crypto.randomUUID().replaceAll("-", "")}`);

  async function load(id: string): Promise<Payment> {
    const payment = await store.get(id);
    if (!payment) throw new FloosError("not_found", `Payment ${id} not found`);
    return payment;
  }

  async function save(
    payment: Payment,
    changes: Partial<Payment>,
    exchanges: Exchange[] = [],
  ): Promise<Payment> {
    const next: Payment = {
      ...payment,
      ...changes,
      exchanges: [...payment.exchanges, ...exchanges].slice(-MAX_EXCHANGES),
      version: payment.version + 1,
      updatedAt: now().toISOString(),
    };
    if (!(await store.update(next, payment.version))) {
      throw new FloosError("conflict", `Payment ${payment.id} was changed by another request`);
    }
    return next;
  }

  function expect(payment: Payment, allowed: PaymentStatus[], operation: string): void {
    if (!allowed.includes(payment.status)) {
      throw new FloosError(
        "invalid_state",
        `Cannot ${operation} a payment that is ${payment.status}`,
      );
    }
  }

  function applyStep(payment: Payment, step: Step): Promise<Payment> {
    const captured = step.status === "captured" && payment.status !== "captured";
    return save(
      payment,
      {
        status: step.status,
        state: { ...payment.state, ...step.state },
        action: step.status === "requires_action" ? step.action : undefined,
        failure: step.failure,
        capturedAmount: captured ? payment.amount : payment.capturedAmount,
      },
      step.exchanges,
    );
  }

  /**
   * Claims the payment by moving it to `processing` before calling the gateway, so concurrent
   * or retried requests fail with a conflict instead of charging twice. If the gateway call
   * throws, the payment stays `processing` until `sync` reads the real result.
   */
  async function run(
    payment: Payment,
    call: (claimed: Payment) => Promise<Step>,
  ): Promise<Payment> {
    const claimed = await save(payment, { status: "processing" });
    let step: Step;
    try {
      step = await call(claimed);
    } catch (error) {
      await save(claimed, { failure: { code: "gateway_unreachable", message: String(error) } });
      throw new FloosError("gateway_error", "Gateway call failed; call sync() to recover", error);
    }
    return applyStep(claimed, step);
  }

  async function followOn(
    payment: Payment,
    call: () => Promise<Outcome>,
    onSuccess: Partial<Payment>,
  ): Promise<Payment> {
    const claimed = await save(payment, { status: "processing" });
    let outcome: Outcome;
    try {
      outcome = await call();
    } catch (error) {
      await save(claimed, { status: payment.status });
      throw new FloosError("gateway_error", "Gateway call failed", error);
    }
    const state = { ...claimed.state, ...outcome.state };
    return outcome.ok
      ? save(claimed, { ...onSuccess, state, failure: undefined }, outcome.exchanges)
      : save(
          claimed,
          { status: payment.status, state, failure: outcome.failure },
          outcome.exchanges,
        );
  }

  return {
    async create(input) {
      assertAmount(input.amount);
      if (input.amount === 0)
        throw new FloosError("invalid_input", "Amount must be greater than zero");
      const at = now().toISOString();
      const payment: Payment = {
        id: createId(),
        orderId: input.orderId,
        amount: input.amount,
        currency: input.currency.toUpperCase(),
        capture: input.capture ?? "auto",
        status: "processing",
        capturedAmount: 0,
        refundedAmount: 0,
        customer: input.customer,
        gateway: gateway.name,
        state: {},
        exchanges: [],
        version: 0,
        createdAt: at,
        updatedAt: at,
      };
      await store.insert(payment);
      try {
        return await applyStep(payment, await gateway.start(payment));
      } catch (error) {
        if (error instanceof FloosError) throw error;
        await save(payment, {
          status: "failed",
          failure: { code: "gateway_unreachable", message: String(error) },
        });
        throw new FloosError("gateway_error", "Gateway call failed", error);
      }
    },

    get: load,

    async advance(id, input, context = {}) {
      const payment = await load(id);
      expect(payment, ["requires_action"], "advance");
      return run(payment, (claimed) => gateway.advance(claimed, input, context));
    },

    async capture(id, amount) {
      const payment = await load(id);
      expect(payment, ["authorized"], "capture");
      const value = amount ?? payment.amount;
      assertAmount(value);
      if (value === 0 || value > payment.amount) {
        throw new FloosError(
          "invalid_input",
          `Capture amount must be between 1 and ${payment.amount}`,
        );
      }
      return followOn(payment, () => gateway.capture(payment, value), {
        status: "captured",
        capturedAmount: value,
      });
    },

    async refund(id, amount) {
      const payment = await load(id);
      expect(payment, ["captured", "partially_refunded"], "refund");
      const refundable = payment.capturedAmount - payment.refundedAmount;
      const value = amount ?? refundable;
      assertAmount(value);
      if (value === 0 || value > refundable) {
        throw new FloosError("invalid_input", `Refund amount must be between 1 and ${refundable}`);
      }
      const refundedAmount = payment.refundedAmount + value;
      return followOn(payment, () => gateway.refund(payment, value), {
        status: refundedAmount === payment.capturedAmount ? "refunded" : "partially_refunded",
        refundedAmount,
      });
    },

    async void(id) {
      const payment = await load(id);
      expect(payment, ["authorized"], "void");
      return followOn(payment, () => gateway.void(payment), { status: "voided" });
    },

    async sync(id) {
      const payment = await load(id);
      expect(payment, ["processing", "requires_action", "authorized"], "sync");
      return applyStep(payment, await gateway.retrieve(payment));
    },
  };
}

export function toClient(payment: Payment): ClientPayment {
  return {
    id: payment.id,
    status: payment.status,
    amount: payment.amount,
    currency: payment.currency,
    action: payment.action,
    failure: payment.failure,
  };
}
