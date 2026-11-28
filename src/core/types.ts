/** A value that survives `JSON.stringify` and a round trip through the host's database. */
export type Json = string | number | boolean | null | Array<Json> | JsonObject;

export type JsonObject = { [key: string]: Json | undefined };

export type PaymentStatus =
  | "requires_action"
  | "processing"
  | "authorized"
  | "captured"
  | "partially_refunded"
  | "refunded"
  | "voided"
  | "failed";

export type CaptureMode = "auto" | "manual";

export interface Customer {
  firstName?: string;
  lastName?: string;
  email?: string;
  phone?: string;
  address1?: string;
  locality?: string;
  administrativeArea?: string;
  postalCode?: string;
  /** ISO 3166-1 alpha-2, e.g. "SA". */
  country?: string;
}

/** What the browser must do next. Rendered by `floos/checkout`. */
export type NextAction =
  | { type: "collect_card"; gateway: string; data: Record<string, string> }
  | {
      type: "frame";
      /** Hidden frames (3DS method, device data collection) or a visible bank challenge. */
      visible: boolean;
      content: { html: string } | { url: string; fields: Record<string, string> };
      size?: { width: number; height: number };
      /**
       * When to call the server again:
       * `now` right after rendering, `return` when the bank posts to your return page,
       * or when `origin` posts a message (falls back after `timeoutMs`).
       */
      resume: "now" | "return" | { origin: string; timeoutMs: number };
    };

export type Operation = "advance" | "capture" | "refund" | "void";

/** What the browser sends back: the `step` it answers and the data it collected. */
export interface AdvanceInput {
  step: number;
  data?: JsonObject;
}

export interface Failure {
  code: string;
  message?: string;
}

/** A raw request/response pair sent to the gateway, kept for reconciliation and debugging. */
export interface Exchange {
  operation: string;
  request?: unknown;
  response?: unknown;
  status?: number;
  at: string;
}

export interface Payment {
  id: string;
  orderId: string;
  amount: number;
  currency: string;
  capture: CaptureMode;
  status: PaymentStatus;
  capturedAmount: number;
  refundedAmount: number;
  customer?: Customer;
  gateway: string;
  /** Gateway-owned state (session ids, transaction ids). Opaque to the host. */
  state: JsonObject;
  action?: NextAction;
  failure?: Failure;
  /** The gateway call in flight while `processing`; still set after a crash until `sync`. */
  pending?: { operation: Operation; amount?: number; startedAt: string };
  exchanges: Array<Exchange>;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** Server-known request details the gateway needs for 3-D Secure. */
export interface RequestContext {
  ipAddress?: string;
  userAgent?: string;
  acceptHeader?: string;
}

export interface Step {
  status: PaymentStatus;
  capturedAmount?: number;
  refundedAmount?: number;
  state?: JsonObject;
  action?: NextAction;
  failure?: Failure;
  exchanges?: Array<Exchange>;
}

export interface Outcome {
  ok: boolean;
  state?: JsonObject;
  failure?: Failure;
  exchanges?: Array<Exchange>;
}

export interface Gateway {
  name: string;
  start(payment: Payment): Promise<Step>;
  advance(payment: Payment, input: JsonObject, context: RequestContext): Promise<Step>;
  /**
   * `capture`, `refund` and `void` resolve with the gateway's clear answer. Throw when the answer is
   * unclear (timeout, pending, unknown): floos then keeps the payment pending until `sync`.
   */
  capture(payment: Payment, amount: number): Promise<Outcome>;
  refund(payment: Payment, amount: number): Promise<Outcome>;
  void(payment: Payment): Promise<Outcome>;
  /** Reads the payment's real status from the gateway. */
  retrieve(payment: Payment): Promise<Step>;
}

/**
 * Persistence owned by the host. `update` must only write when the stored
 * version equals `expectedVersion` (compare-and-set) and return whether it did.
 */
export interface Store {
  get(id: string): Promise<Payment | undefined>;
  insert(payment: Payment): Promise<void>;
  update(payment: Payment, expectedVersion: number): Promise<boolean>;
}
