import { collectBrowser } from "../core/browser.ts";
import type { ClientPayment } from "../core/payments.ts";
import { readReturnMessage } from "../core/return-page.ts";
import type { AdvanceInput, JsonObject, NextAction } from "../core/types.ts";
import type { CardDriver, FieldEvent, FieldName, FieldState } from "./driver.ts";

export type { CardDriver, FieldAppearance, FieldEvent, FieldName, FieldState, FieldStyle } from "./driver.ts";

export type CheckoutStatus =
  | "idle"
  | "loading"
  | "ready"
  | "submitting"
  | "authenticating"
  | "challenge"
  | "succeeded"
  | "failed";

export interface CheckoutState {
  status: CheckoutStatus;
  payment?: ClientPayment;
  error?: string;
  /** Live state of each hosted field the gateway reports on. */
  fields: Partial<Record<FieldName, FieldState>>;
  /** Card brand detected from the number, e.g. `visa`, `mastercard`, `mada`. */
  brand?: string;
}

export type FrameAction = Extract<NextAction, { type: "frame" }>;

export type CheckoutEvent =
  | { type: "received"; payment: ClientPayment }
  | { type: "mounted" }
  | { type: "pay" }
  | { type: "collected"; data: JsonObject }
  | { type: "rejected"; error: string }
  | { type: "resumed"; data: JsonObject }
  | { type: "failed"; error: string }
  | FieldEvent;

export type CheckoutEffect =
  | { type: "mount"; gateway: string; data: Record<string, string> }
  | { type: "collect" }
  | { type: "submit"; input: AdvanceInput }
  | { type: "frame"; action: FrameAction }
  | { type: "clear" }
  | { type: "refresh" };

const emptyField: FieldState = { empty: true, valid: false, focused: false };

const finished = new Set(["authorized", "captured", "partially_refunded", "refunded", "voided"]);

/** The checkout's whole behaviour as a pure function: the next state and the effects to run. */
export function update(state: CheckoutState, event: CheckoutEvent): [CheckoutState, Array<CheckoutEffect>] {
  switch (event.type) {
    case "received":
      return receive(state, event.payment);
    case "mounted":
      if (state.status !== "loading") {
        return [state, []];
      }
      return [patch(state, { status: "ready" }), []];
    case "pay":
      if (state.status !== "ready") {
        return [state, []];
      }
      return [patch(state, { status: "submitting", error: undefined }), [{ type: "collect" }]];
    case "collected":
      if (state.status !== "submitting" || !state.payment) {
        return [state, []];
      }
      return [state, [{ type: "submit", input: { step: state.payment.step, data: event.data } }]];
    case "rejected":
      if (state.status !== "submitting") {
        return [state, []];
      }
      return [patch(state, { status: "ready", error: event.error }), []];
    case "resumed":
      if (
        state.payment?.action?.type !== "frame" ||
        (state.status !== "authenticating" && state.status !== "challenge")
      ) {
        return [state, []];
      }
      return [
        patch(state, { status: "authenticating" }),
        [{ type: "clear" }, { type: "submit", input: { step: state.payment.step, data: event.data } }],
      ];
    case "failed":
      return [patch(state, { status: "failed", error: event.error }), [{ type: "clear" }]];
    case "field": {
      const field = Object.assign({}, emptyField, state.fields[event.field], event.change);
      return [patch(state, { fields: Object.assign({}, state.fields, { [event.field]: field }) }), []];
    }
    case "brand":
      return [patch(state, { brand: event.brand }), []];
  }
}

function patch(state: CheckoutState, changes: Partial<CheckoutState>): CheckoutState {
  return Object.assign({}, state, changes);
}

function receive(state: CheckoutState, payment: ClientPayment): [CheckoutState, Array<CheckoutEffect>] {
  const error = payment.failure?.message ?? payment.failure?.code;
  const { fields, brand } = state;
  if (finished.has(payment.status)) {
    return [{ status: "succeeded", payment, fields, brand }, [{ type: "clear" }]];
  }
  if (payment.status === "failed") {
    return [{ status: "failed", payment, error, fields, brand }, [{ type: "clear" }]];
  }
  if (payment.status === "processing" || !payment.action) {
    return [{ status: "authenticating", payment, fields, brand }, [{ type: "clear" }, { type: "refresh" }]];
  }
  if (payment.action.type === "collect_card") {
    return [
      { status: "loading", payment, error, fields: {} },
      [{ type: "mount", gateway: payment.action.gateway, data: payment.action.data }],
    ];
  }
  let status: CheckoutStatus = "authenticating";
  if (payment.action.visible) {
    status = "challenge";
  }
  return [{ status, payment, fields, brand }, [{ type: "frame", action: payment.action }]];
}

/** What a payment form usually renders, derived from the state. */
export interface CheckoutView {
  /** The fields are mounted, nothing is in flight, and no field reports an error. */
  canPay: boolean;
  /** Fields are loading, or the card or the bank is being checked. */
  busy: boolean;
  /** The bank's challenge is showing in your frames container. */
  challenge: boolean;
  /** The payment succeeded or failed; nothing more will happen. */
  done: boolean;
  error?: string;
}

export function view(state: CheckoutState): CheckoutView {
  const { status } = state;
  return {
    canPay: status === "ready" && Object.values(state.fields).every((field) => !field.error),
    busy: status === "loading" || status === "submitting" || status === "authenticating",
    challenge: status === "challenge",
    done: status === "succeeded" || status === "failed",
    error: state.error,
  };
}

/** Where 3-D Secure frames are rendered. Pass an element, or your own renderer. */
export interface FrameHost {
  render(action: FrameAction): void;
  clear(): void;
}

export interface CheckoutOptions {
  driver: CardDriver;
  /** Sends `input` to your server, which calls `payments.advance` and returns `toClient(payment)`. */
  submit: (input: AdvanceInput) => Promise<ClientPayment>;
  /** Asks your server for the latest status (`payments.sync` → `toClient`) while the bank is still deciding. */
  refresh: () => Promise<ClientPayment>;
  /** Container for 3-D Secure frames: hidden device checks and the visible bank challenge. */
  frames: HTMLElement | FrameHost;
  refreshIntervalMs?: number;
}

export interface Checkout {
  subscribe(listener: () => void): () => void;
  getSnapshot(): CheckoutState;
  /** Begins, or resumes after a reload, the payment returned by `payments.create`. */
  start(payment: ClientPayment): void;
  /** Tokenizes the card fields and continues the payment. */
  pay(): void;
  destroy(): void;
}

/** Runs `update` and its effects. Read it with `useSyncExternalStore`, a Svelte store, or plain callbacks. */
export function createCheckout(options: CheckoutOptions): Checkout {
  const frames = frameHost(options.frames);
  const listeners = new Set<() => void>();
  const stops = new Set<() => void>();
  let state: CheckoutState = { status: "idle", fields: {} };

  function dispatch(event: CheckoutEvent): void {
    const [next, effects] = update(state, event);
    state = next;
    for (const listener of listeners) {
      listener();
    }
    for (const effect of effects) {
      run(effect);
    }
  }

  function attempt(
    work: () => Promise<CheckoutEvent>,
    onError: (error: string) => CheckoutEvent = (error) => ({ type: "failed", error }),
  ) {
    work().then(dispatch, (error: unknown) => dispatch(onError(errorMessage(error))));
  }

  function run(effect: CheckoutEffect): void {
    switch (effect.type) {
      case "mount":
        return attempt(async () => {
          if (effect.gateway !== options.driver.gateway) {
            throw new Error(
              `The payment uses ${effect.gateway}, but the card fields are for ${options.driver.gateway}`,
            );
          }
          await options.driver.mount(effect.data, dispatch);
          return { type: "mounted" };
        });
      case "collect":
        return attempt(
          async () => ({
            type: "collected",
            data: Object.assign({}, await options.driver.collect(), { browser: collectBrowser() }),
          }),
          (error) => ({ type: "rejected", error }),
        );
      case "submit":
        return attempt(async () => ({
          type: "received",
          payment: await options.submit(effect.input),
        }));
      case "refresh":
        return later(options.refreshIntervalMs ?? 3000, () =>
          attempt(async () => ({ type: "received", payment: await options.refresh() })),
        );
      case "frame":
        frames.render(effect.action);
        return resume(effect.action.resume);
      case "clear":
        for (const stop of stops) {
          stop();
        }
        return frames.clear();
    }
  }

  const resumed = () => dispatch({ type: "resumed", data: {} });

  function resume(when: FrameAction["resume"]): void {
    if (when === "now") {
      return resumed();
    }
    if (when === "return") {
      return listen((event) => {
        if (event.origin !== location.origin) {
          return;
        }
        const fields = readReturnMessage(event.data);
        if (fields) {
          dispatch({ type: "resumed", data: fields });
        }
      });
    }
    later(when.timeoutMs, resumed);
    listen((event) => {
      if (event.origin === when.origin) {
        resumed();
      }
    });
  }

  function listen(onMessage: (event: MessageEvent<unknown>) => void): void {
    addEventListener("message", onMessage);
    stops.add(() => removeEventListener("message", onMessage));
  }

  function later(ms: number, callback: () => void): void {
    const timer = setTimeout(callback, ms);
    stops.add(() => clearTimeout(timer));
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => state,
    start: (payment) => dispatch({ type: "received", payment }),
    pay: () => dispatch({ type: "pay" }),
    destroy() {
      run({ type: "clear" });
      options.driver.destroy?.();
      listeners.clear();
    },
  };
}

function frameHost(frames: HTMLElement | FrameHost): FrameHost {
  if ("render" in frames) {
    return frames;
  }
  return elementFrames(frames);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** Renders frames into a host element. Hidden frames are zero-sized; the challenge frame fills the element. */
export function elementFrames(container: HTMLElement): FrameHost {
  return {
    render(action) {
      const frame = document.createElement("iframe");
      frame.name = `floos-${crypto.randomUUID()}`;
      frame.dataset.floosFrame = "hidden";
      frame.style.border = "0";
      frame.width = "0";
      frame.height = "0";
      if (action.visible) {
        frame.dataset.floosFrame = "challenge";
        frame.width = String(action.size?.width ?? "100%");
        frame.height = String(action.size?.height ?? 600);
      }
      container.replaceChildren(frame);
      if ("html" in action.content) {
        frame.srcdoc = action.content.html;
        return;
      }
      const form = document.createElement("form");
      form.method = "POST";
      form.action = action.content.url;
      form.target = frame.name;
      for (const [name, value] of Object.entries(action.content.fields)) {
        form.append(Object.assign(document.createElement("input"), { type: "hidden", name, value }));
      }
      container.append(form);
      form.submit();
      form.remove();
    },
    clear() {
      container.replaceChildren();
    },
  };
}
