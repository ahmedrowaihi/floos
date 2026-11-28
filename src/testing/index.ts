import type { Gateway, JsonObject, Outcome, Payment, Step, Store } from "../core/types.ts";

/** In-memory compare-and-set store for tests and prototypes. */
export function memoryStore(): Store & { payments: Map<string, Payment> } {
  const payments = new Map<string, Payment>();
  return {
    payments,
    async get(id) {
      const payment = payments.get(id);
      return payment && structuredClone(payment);
    },
    async insert(payment) {
      if (payments.has(payment.id)) {
        throw new Error(`Payment ${payment.id} already exists`);
      }
      payments.set(payment.id, structuredClone(payment));
    },
    async update(payment, expectedVersion) {
      if (payments.get(payment.id)?.version !== expectedVersion) {
        return false;
      }
      payments.set(payment.id, structuredClone(payment));
      return true;
    },
  };
}

export interface FakeGatewayOptions {
  /** Called for each `advance`; defaults to approving the payment. */
  advance?: (payment: Payment, input: JsonObject) => Step | Promise<Step>;
  outcome?: (operation: "capture" | "refund" | "void", payment: Payment, amount?: number) => Outcome;
}

/** A gateway that never leaves the process: collect card, then approve or decline. */
export function fakeGateway(options: FakeGatewayOptions = {}): Gateway & { calls: Array<string> } {
  const calls: Array<string> = [];
  return {
    name: "fake",
    calls,
    async start() {
      calls.push("start");
      return {
        status: "requires_action",
        action: { type: "collect_card", gateway: "fake", data: {} },
      };
    },
    async advance(payment, input) {
      calls.push("advance");
      if (options.advance) {
        return options.advance(payment, input);
      }
      return input.decline ? { status: "failed", failure: { code: "declined" } } : approve(payment);
    },
    async capture(payment, amount) {
      calls.push("capture");
      return options.outcome?.("capture", payment, amount) ?? { ok: true };
    },
    async refund(payment, amount) {
      calls.push("refund");
      return options.outcome?.("refund", payment, amount) ?? { ok: true };
    },
    async void(payment) {
      calls.push("void");
      return options.outcome?.("void", payment) ?? { ok: true };
    },
    async retrieve(payment) {
      calls.push("retrieve");
      return payment.status === "processing" ? approve(payment) : { status: payment.status };
    },
  };
}

function approve(payment: Payment): Step {
  return payment.capture === "auto" ? { status: "captured", capturedAmount: payment.amount } : { status: "authorized" };
}

export { mockFetch } from "./fetch.ts";
export type { RecordedRequest, Route } from "./fetch.ts";
