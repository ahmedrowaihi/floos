import { fieldNames } from "../checkout/driver.ts";
import type { CardDriver, FieldAppearance, FieldEvent, FieldName, FieldState, FieldStyle } from "../checkout/driver.ts";
import { loadScript } from "../core/script.ts";

export interface MpgsFieldsOptions {
  /** CSS selectors of readonly `<input>` elements that MPGS replaces with secure iframes. */
  fields: {
    number: string;
    securityCode: string;
    expiryMonth: string;
    expiryYear: string;
    nameOnCard?: string;
  };
  /** MPGS styles the focus, hover and placeholder states inside its fields. */
  appearance?: Pick<FieldAppearance, "focus" | "hover" | "placeholder">;
}

interface MpgsFormResponse {
  status: string;
}

type FieldCallback = (selector: string) => void;

// Field callbacks and styles are missing from older `session.js` versions, so each is optional.
declare const PaymentSession: {
  configure(config: unknown): void;
  updateSessionFromForm(type: "card"): void;
  onFocus?(roles: Array<string>, callback: FieldCallback): void;
  onBlur?(roles: Array<string>, callback: FieldCallback): void;
  onEmptinessChange?(roles: Array<string>, callback: (selector: string, result: { isEmpty: boolean }) => void): void;
  onValidityChange?(
    roles: Array<string>,
    callback: (selector: string, result: { isValid: boolean; errorReason?: string }) => void,
  ): void;
  onCardTypeChange?(callback: (selector: string, result: { status: string; brand?: string }) => void): void;
  setFocusStyle?(roles: Array<string>, styles: Record<string, string>): void;
  setHoverStyle?(roles: Array<string>, styles: Record<string, string>): void;
  setPlaceholderStyle?(roles: Array<string>, styles: Record<string, string>): void;
};

/** Card fields hosted by MPGS (`session.js`). Card data never touches your page or server. */
export function mpgsFields(options: MpgsFieldsOptions): CardDriver {
  let pending: PromiseWithResolvers<MpgsFormResponse> | undefined;

  return {
    gateway: "mpgs",

    async mount({ sessionId, scriptUrl }, emit) {
      if (!sessionId || !scriptUrl) {
        throw new Error("MPGS card data has no session");
      }
      await loadScript(scriptUrl);
      await new Promise<void>((resolve, reject) => {
        PaymentSession.configure({
          session: sessionId,
          fields: { card: options.fields },
          frameEmbeddingMitigation: ["javascript"],
          interaction: {
            displayControl: { formatCard: "EMBOSSED", invalidFieldCharacters: "REJECT" },
          },
          callbacks: {
            initialized: (response: MpgsFormResponse) => {
              if (response.status !== "ok") {
                reject(new Error(`MPGS fields failed: ${response.status}`));
                return;
              }
              resolve();
            },
            formSessionUpdate: (response: MpgsFormResponse) => pending?.resolve(response),
          },
        });
      });
      watchFields(options, emit);
    },

    async collect() {
      pending = Promise.withResolvers();
      PaymentSession.updateSessionFromForm("card");
      const response = await pending.promise;
      pending = undefined;
      if (response.status !== "ok") {
        throw new Error(`Card details invalid: ${response.status}`);
      }
      return {};
    },
  };
}

function watchFields({ fields, appearance = {} }: MpgsFieldsOptions, emit: (event: FieldEvent) => void): void {
  const names = fieldNames.filter((name) => fields[name] !== undefined);
  const roles = names.map((name) => `card.${name}`);
  // MPGS doesn't take focus or hover styles for the name field.
  const styled = roles.filter((role) => role !== "card.nameOnCard");
  const report = (selector: string, change: Partial<FieldState>) => {
    const field: FieldName | undefined = names.find((name) => fields[name] === selector);
    if (field) {
      emit({ type: "field", field, change });
    }
  };

  PaymentSession.onFocus?.(roles, (selector) => report(selector, { focused: true }));
  PaymentSession.onBlur?.(roles, (selector) => report(selector, { focused: false }));
  PaymentSession.onEmptinessChange?.(roles, (selector, { isEmpty }) => report(selector, { empty: isEmpty }));
  PaymentSession.onValidityChange?.(roles, (selector, { isValid, errorReason }) => {
    const change: Partial<FieldState> = { valid: isValid, error: undefined };
    if (!isValid) {
      change.error = errorReason?.toLowerCase();
    }
    report(selector, change);
  });
  PaymentSession.onCardTypeChange?.((_selector, { status, brand }) => {
    if (status !== "SUPPORTED") {
      emit({ type: "brand", brand: undefined });
      return;
    }
    emit({ type: "brand", brand: brand?.toLowerCase() });
  });

  if (appearance.focus) {
    PaymentSession.setFocusStyle?.(styled, camelCase(appearance.focus));
  }
  if (appearance.hover) {
    PaymentSession.setHoverStyle?.(styled, camelCase(appearance.hover));
  }
  if (appearance.placeholder) {
    PaymentSession.setPlaceholderStyle?.(roles, camelCase(appearance.placeholder));
  }
}

/** MPGS takes JavaScript style names: `font-size` → `fontSize`. */
function camelCase(style: FieldStyle): Record<string, string> {
  const entries: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(style)) {
    if (value !== undefined) {
      entries.push([name.replaceAll(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase()), value]);
    }
  }
  return Object.fromEntries(entries);
}
