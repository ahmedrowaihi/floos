import { FloosError } from "./errors.ts";
import { REQUEST_TIMEOUT_MS } from "./http.ts";
import { object, toJson } from "./json.ts";
import { assertAmount } from "./money.ts";
import type {
  AdvanceInput,
  CaptureMode,
  Customer,
  Exchange,
  Failure,
  Gateway,
  NextAction,
  Operation,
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
  /** Sent back with the next `advance` so a repeated request can't answer a newer step. */
  step: number;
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
  advance(id: string, input: AdvanceInput, context?: RequestContext): Promise<Payment>;
  capture(id: string, amount?: number): Promise<Payment>;
  refund(id: string, amount?: number): Promise<Payment>;
  void(id: string): Promise<Payment>;
  /** Re-reads the status from the gateway. Use after a timeout, a crash or a webhook. */
  sync(id: string): Promise<Payment>;
}

const MAX_EXCHANGES = 50;
const IN_FLIGHT_LEASE_MS = REQUEST_TIMEOUT_MS * 4;

export function createPayments({ gateway, store, createId = defaultId }: PaymentsOptions): Payments {
  async function load(id: string): Promise<Payment> {
    const payment = await store.get(id);
    if (!payment) {
      throw new FloosError("not_found", `Payment ${id} not found`);
    }
    return payment;
  }

  async function save(payment: Payment, changes: Partial<Payment>, exchanges: Array<Exchange> = []): Promise<Payment> {
    const next: Payment = Object.assign({}, payment, changes, {
      exchanges: payment.exchanges.concat(exchanges).slice(-MAX_EXCHANGES),
      version: payment.version + 1,
      updatedAt: new Date().toISOString(),
    });
    if (!(await store.update(next, payment.version))) {
      throw new FloosError("conflict", `Payment ${payment.id} was changed by another request`);
    }
    return next;
  }

  /**
   * Claims the payment as `processing` before calling the gateway, so a concurrent or repeated
   * request fails with a conflict instead of charging twice. If the call throws, the payment stays
   * `processing` with `pending` set until `sync` reads the real result from the gateway.
   * While a call is in flight, `sync` refuses to touch the payment, so results are never overwritten.
   */
  async function transact(
    payment: Payment,
    pending: { operation: Operation; amount?: number },
    call: (claimed: Payment) => Promise<Step>,
  ): Promise<Payment> {
    const claimed = await save(payment, {
      status: "processing",
      pending: { operation: pending.operation, amount: pending.amount, startedAt: new Date().toISOString() },
      failure: undefined,
    });
    let step: Step;
    try {
      step = await call(claimed);
    } catch (error) {
      await save(claimed, {
        failure: { code: "gateway_unreachable", message: String(error) },
      });
      throw new FloosError("gateway_error", "Gateway call failed; call sync() to recover", error);
    }
    return save(claimed, applyStep(claimed, step), step.exchanges);
  }

  return {
    async create(input) {
      expectAmount(input.amount, Number.MAX_SAFE_INTEGER, "Payment");
      const at = new Date().toISOString();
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
      let step: Step;
      try {
        step = await gateway.start(payment);
      } catch (error) {
        await save(payment, {
          status: "failed",
          failure: { code: "gateway_unreachable", message: String(error) },
        });
        throw new FloosError("gateway_error", "Gateway call failed", error);
      }
      return save(payment, applyStep(payment, step), step.exchanges);
    },

    get: load,

    async advance(id, input, context = {}) {
      const payment = await load(id);
      expectStatus(payment, ["requires_action"], "advance");
      if (input.step !== payment.version) {
        throw new FloosError("conflict", `Step ${input.step} was already answered`);
      }
      return transact(payment, { operation: "advance" }, (claimed) =>
        gateway.advance(claimed, object(toJson(input.data)), context),
      );
    },

    async capture(id, amount) {
      const payment = await load(id);
      expectStatus(payment, ["authorized"], "capture");
      const value = amount ?? payment.amount;
      expectAmount(value, payment.amount, "Capture");
      return transact(payment, { operation: "capture", amount: value }, async (claimed) =>
        outcomeStep(payment, await gateway.capture(claimed, value), {
          status: "captured",
          capturedAmount: value,
        }),
      );
    },

    async refund(id, amount) {
      const payment = await load(id);
      expectStatus(payment, ["captured", "partially_refunded"], "refund");
      const refundable = payment.capturedAmount - payment.refundedAmount;
      const value = amount ?? refundable;
      expectAmount(value, refundable, "Refund");
      const refundedAmount = payment.refundedAmount + value;
      let status: PaymentStatus = "partially_refunded";
      if (refundedAmount === payment.capturedAmount) {
        status = "refunded";
      }
      return transact(payment, { operation: "refund", amount: value }, async (claimed) =>
        outcomeStep(payment, await gateway.refund(claimed, value), { status, refundedAmount }),
      );
    },

    async void(id) {
      const payment = await load(id);
      expectStatus(payment, ["authorized"], "void");
      return transact(payment, { operation: "void" }, async (claimed) =>
        outcomeStep(payment, await gateway.void(claimed), { status: "voided" }),
      );
    },

    async sync(id) {
      const payment = await load(id);
      const running = inFlight(payment);
      if (running) {
        throw new FloosError("conflict", `A ${running.operation} is still in progress`);
      }
      const step = await gateway.retrieve(payment);
      // Still unresolved: keep the claim, and its failure, so the next sync (a webhook) isn't refused as in flight.
      const changes = applyStep(payment, step);
      if (step.status === "processing") {
        changes.pending = payment.pending;
        changes.failure = step.failure ?? payment.failure;
      }
      return save(payment, changes, step.exchanges);
    },
  };
}

function expectStatus(payment: Payment, allowed: Array<PaymentStatus>, operation: string): void {
  if (!allowed.includes(payment.status)) {
    throw new FloosError("invalid_state", `Cannot ${operation} a payment that is ${payment.status}`);
  }
}

function expectAmount(amount: number, max: number, operation: string): void {
  assertAmount(amount);
  if (amount === 0 || amount > max) {
    throw new FloosError("invalid_input", `${operation} amount must be between 1 and ${max}`);
  }
}

/** A claimed call that hasn't failed and isn't older than the lease is assumed to still be running. */
function inFlight({ status, pending, failure }: Payment): Payment["pending"] {
  if (status !== "processing" || !pending || failure) {
    return undefined;
  }
  if (Date.now() - Date.parse(pending.startedAt) >= IN_FLIGHT_LEASE_MS) {
    return undefined;
  }
  return pending;
}

function defaultId(): string {
  return `pay_${crypto.randomUUID().replaceAll("-", "")}`;
}

function applyStep(payment: Payment, step: Step): Partial<Payment> {
  const changes: Partial<Payment> = {
    status: step.status,
    state: Object.assign({}, payment.state, step.state),
    action: undefined,
    failure: step.failure,
    pending: undefined,
    capturedAmount: step.capturedAmount ?? payment.capturedAmount,
    refundedAmount: step.refundedAmount ?? payment.refundedAmount,
  };
  if (step.status === "requires_action") {
    changes.action = step.action;
  }
  if (step.status === "captured" && step.capturedAmount === undefined && !payment.capturedAmount) {
    changes.capturedAmount = payment.amount;
  }
  return changes;
}

/** A capture, refund or void the gateway refused leaves the payment as it was, with the reason. */
function outcomeStep(before: Payment, outcome: Outcome, success: Step): Step {
  if (!outcome.ok) {
    return { status: before.status, failure: outcome.failure, state: outcome.state, exchanges: outcome.exchanges };
  }
  return {
    status: success.status,
    capturedAmount: success.capturedAmount,
    refundedAmount: success.refundedAmount,
    state: outcome.state,
    exchanges: outcome.exchanges,
  };
}

export function toClient(payment: Payment): ClientPayment {
  return {
    id: payment.id,
    step: payment.version,
    status: payment.status,
    amount: payment.amount,
    currency: payment.currency,
    action: payment.action,
    failure: payment.failure,
  };
}
