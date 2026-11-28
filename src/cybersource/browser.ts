import type { CardDriver, FieldAppearance, FieldEvent, FieldState, FieldStyle } from "../checkout/driver.ts";
import { field, text, toJson } from "../core/json.ts";
import { loadScript } from "../core/script.ts";

export interface CybersourceFieldsOptions {
  /** Host-owned containers that receive the secure Microform iframes. */
  number: string | HTMLElement;
  securityCode: string | HTMLElement;
  /** Expiry is collected by your own inputs; Microform only hosts number and CVV. */
  expiry: () => { month: string; year: string };
  /**
   * Microform styles only the text (color, font, line-height). Its containers get `flex-microform-focused`,
   * `-valid` and `-invalid` classes for your own CSS.
   */
  appearance?: FieldAppearance;
}

interface MicroformChange {
  card?: Array<{ name: string }>;
  valid: boolean;
  couldBeValid: boolean;
  empty: boolean;
}

interface MicroformField {
  load(container: string | HTMLElement): void;
  on(type: "focus" | "blur", listener: () => void): void;
  on(type: "change", listener: (data: MicroformChange) => void): void;
}

interface Microform {
  createField(type: "number" | "securityCode", options?: unknown): MicroformField;
  createToken(
    options: { expirationMonth: string; expirationYear: string },
    callback: (error: { message?: string } | null, token: string) => void,
  ): void;
}

declare const Flex: new (captureContext: string) => {
  microform(type: "card", options?: { styles?: Record<string, FieldStyle> }): Microform;
};

function decodeContext(captureContext: string) {
  const payload = captureContext.split(".")[1] ?? "";
  const data = field(toJson(JSON.parse(atob(payload.replaceAll("-", "+").replaceAll("_", "/")))), "ctx", 0, "data");
  const clientLibrary = text(data, "clientLibrary");
  if (!clientLibrary) {
    throw new Error("Capture context has no client library");
  }
  return { clientLibrary, clientLibraryIntegrity: text(data, "clientLibraryIntegrity") };
}

/** Cybersource Microform v2 card fields. The library URL and integrity hash come from the capture context. */
export function cybersourceFields(options: CybersourceFieldsOptions): CardDriver {
  let microform: Microform | undefined;

  return {
    gateway: "cybersource",

    async mount({ captureContext }, emit) {
      if (!captureContext) {
        throw new Error("Cybersource card data has no capture context");
      }
      const { clientLibrary, clientLibraryIntegrity } = decodeContext(captureContext);
      await loadScript(clientLibrary, clientLibraryIntegrity);
      microform = new Flex(captureContext).microform("card", { styles: microformStyles(options.appearance ?? {}) });
      const number = microform.createField("number");
      const securityCode = microform.createField("securityCode");
      number.load(options.number);
      securityCode.load(options.securityCode);
      watchField(number, "number", emit);
      watchField(securityCode, "securityCode", emit);
    },

    async collect() {
      if (!microform) {
        throw new Error("Card fields are not mounted");
      }
      const { month, year } = options.expiry();
      const form = microform;
      const transientToken = await new Promise<string>((resolve, reject) => {
        form.createToken({ expirationMonth: month, expirationYear: year }, (error, token) => {
          if (error) {
            reject(new Error(error.message ?? "Card details invalid"));
            return;
          }
          resolve(token);
        });
      });
      return { transientToken };
    },
  };
}

function watchField(input: MicroformField, name: "number" | "securityCode", emit: (event: FieldEvent) => void): void {
  input.on("focus", () => emit({ type: "field", field: name, change: { focused: true } }));
  input.on("blur", () => emit({ type: "field", field: name, change: { focused: false } }));
  input.on("change", ({ card, valid, couldBeValid, empty }) => {
    const change: Partial<FieldState> = { empty, valid, error: undefined };
    if (!valid && !couldBeValid) {
      change.error = "invalid_value";
    }
    emit({ type: "field", field: name, change });
    if (name !== "number") {
      return;
    }
    if (card?.length !== 1) {
      emit({ type: "brand", brand: undefined });
      return;
    }
    emit({ type: "brand", brand: card[0]?.name });
  });
}

function microformStyles({ base, focus, hover, placeholder, valid, invalid }: FieldAppearance) {
  const styles = { input: base, ":focus": focus, ":hover": hover, "::placeholder": placeholder, valid, invalid };
  const defined: Record<string, FieldStyle> = {};
  for (const [state, style] of Object.entries(styles)) {
    if (style) {
      defined[state] = style;
    }
  }
  return defined;
}
