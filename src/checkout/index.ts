import type { ClientPayment } from "../core/payments.ts";
import type { NextAction } from "../core/types.ts";
import type { CardDriver } from "./driver.ts";

export type { CardDriver } from "./driver.ts";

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
}

type FrameAction = Extract<NextAction, { type: "frame" }>;

/** Where 3-D Secure frames are rendered. Pass an element, or your own renderer. */
export interface FrameHost {
  render(action: FrameAction): void;
  clear(): void;
}

export interface CheckoutOptions {
  driver: CardDriver;
  /** Sends `input` to your server, which calls `payments.advance` and returns `toClient(payment)`. */
  submit: (input: Record<string, unknown>) => Promise<ClientPayment>;
  /** Container for 3-D Secure frames: hidden device checks and the visible bank challenge. */
  frames: HTMLElement | FrameHost;
}

export interface Checkout {
  subscribe(listener: () => void): () => void;
  getSnapshot(): CheckoutState;
  /** Begins (or resumes after a reload) the payment returned by `payments.create`. */
  start(payment: ClientPayment): Promise<void>;
  /** Tokenizes the card fields and continues the payment. */
  pay(): Promise<void>;
  destroy(): void;
}

/** A framework-free checkout store. Read it with `useSyncExternalStore`, a Svelte store, or plain callbacks. */
export function createCheckout(options: CheckoutOptions): Checkout {
  const frames = "render" in options.frames ? options.frames : elementFrames(options.frames);
  const listeners = new Set<() => void>();
  const cleanups = new Set<() => void>();
  let state: CheckoutState = { status: "idle" };

  function set(next: Partial<CheckoutState>) {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  }

  async function send(input: Record<string, unknown>) {
    try {
      await handle(await options.submit(input));
    } catch (error) {
      frames.clear();
      set({ status: "failed", error: message(error) });
    }
  }

  async function handle(payment: ClientPayment): Promise<void> {
    set({ payment, error: payment.failure?.message ?? payment.failure?.code });
    if (payment.status === "failed") {
      frames.clear();
      return set({ status: "failed" });
    }
    if (payment.status !== "requires_action" || !payment.action) {
      frames.clear();
      return set({ status: payment.status === "processing" ? "authenticating" : "succeeded" });
    }

    const action = payment.action;
    if (action.type === "collect_card") {
      set({ status: "loading" });
      await options.driver.mount(action.data);
      return set({ status: "ready" });
    }

    frames.render(action);
    const resume = action.resume;
    if (resume === "now") return send({});
    if (resume === "return") {
      set({ status: "challenge" });
      const fields = await waitForMessage((event) =>
        event.origin === location.origin && event.data?.floos === "return"
          ? (event.data.fields ?? {})
          : undefined,
      );
      frames.clear();
      set({ status: "authenticating" });
      return send(fields);
    }
    set({ status: "authenticating" });
    await waitForMessage(
      (event) => (event.origin === resume.origin ? true : undefined),
      resume.timeoutMs,
    );
    return send({});
  }

  function waitForMessage<T>(
    match: (event: MessageEvent) => T | undefined,
    timeoutMs?: number,
  ): Promise<T | undefined> {
    return new Promise((resolve) => {
      const done = (value: T | undefined) => {
        cleanup();
        resolve(value);
      };
      const onMessage = (event: MessageEvent) => {
        const value = match(event);
        if (value !== undefined) done(value);
      };
      const timer =
        timeoutMs === undefined ? undefined : setTimeout(() => done(undefined), timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        removeEventListener("message", onMessage);
        cleanups.delete(cleanup);
      };
      addEventListener("message", onMessage);
      cleanups.add(cleanup);
    });
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => state,
    async start(payment) {
      try {
        await handle(payment);
      } catch (error) {
        set({ status: "failed", error: message(error) });
      }
    },
    async pay() {
      if (state.status !== "ready") return;
      set({ status: "submitting", error: undefined });
      let input: Record<string, unknown>;
      try {
        input = await options.driver.collect();
      } catch (error) {
        return set({ status: "ready", error: message(error) });
      }
      await send({ ...input, browser: browserInfo() });
    },
    destroy() {
      for (const cleanup of cleanups) cleanup();
      frames.clear();
      options.driver.destroy?.();
      listeners.clear();
    },
  };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function browserInfo(): Record<string, unknown> {
  if (typeof screen === "undefined") return {};
  return {
    colorDepth: screen.colorDepth,
    screenHeight: screen.height,
    screenWidth: screen.width,
    language: navigator.language,
    timeZone: new Date().getTimezoneOffset(),
  };
}

/** Renders frames into a host element. Hidden frames are zero-sized; the challenge frame fills the element. */
export function elementFrames(container: HTMLElement): FrameHost {
  return {
    render(action) {
      container.replaceChildren();
      const frame = document.createElement("iframe");
      frame.name = `floos-${crypto.randomUUID()}`;
      frame.dataset.floosFrame = action.visible ? "challenge" : "hidden";
      frame.style.border = "0";
      if (action.visible) {
        frame.width = String(action.size?.width ?? "100%");
        frame.height = String(action.size?.height ?? 600);
      } else {
        frame.width = frame.height = "0";
        frame.style.position = "absolute";
      }
      container.append(frame);

      if ("html" in action.content) {
        frame.srcdoc = action.content.html;
        return;
      }
      const form = document.createElement("form");
      form.method = "POST";
      form.action = action.content.url;
      form.target = frame.name;
      for (const [name, value] of Object.entries(action.content.fields)) {
        const input = document.createElement("input");
        input.type = "hidden";
        input.name = name;
        input.value = value;
        form.append(input);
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
