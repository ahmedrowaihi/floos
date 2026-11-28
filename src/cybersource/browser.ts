import type { CardDriver } from "../checkout/driver.ts";
import { field, text, toJson } from "../core/json.ts";
import { loadScript } from "../core/script.ts";

export interface CybersourceFieldsOptions {
  /** Host-owned containers that receive the secure Microform iframes. */
  number: string | HTMLElement;
  securityCode: string | HTMLElement;
  /** Expiry is collected by your own inputs; Microform only hosts number and CVV. */
  expiry: () => { month: string; year: string };
  /** Microform styles by state, e.g. `{ input: { "font-size": "16px" }, invalid: { color: "#b00" } }`. */
  styles?: Record<string, Record<string, string>>;
}

interface MicroformField {
  load(container: string | HTMLElement): void;
}

interface Microform {
  createField(type: "number" | "securityCode", options?: unknown): MicroformField;
  createToken(
    options: { expirationMonth: string; expirationYear: string },
    callback: (error: { message?: string; details?: unknown } | null, token: string) => void,
  ): void;
}

declare const Flex: new (captureContext: string) => {
  microform(type: "card", options?: unknown): Microform;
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

    async mount({ captureContext }) {
      if (!captureContext) {
        throw new Error("Cybersource card data has no capture context");
      }
      const { clientLibrary, clientLibraryIntegrity } = decodeContext(captureContext);
      await loadScript(clientLibrary, clientLibraryIntegrity);
      microform = new Flex(captureContext).microform("card", { styles: options.styles });
      microform.createField("number").load(options.number);
      microform.createField("securityCode").load(options.securityCode);
    },

    async collect() {
      if (!microform) {
        throw new Error("Card fields are not mounted");
      }
      const { month, year } = options.expiry();
      const form = microform;
      const transientToken = await new Promise<string>((resolve, reject) => {
        form.createToken({ expirationMonth: month, expirationYear: year }, (error, token) =>
          error
            ? reject(
                Object.assign(new Error(error.message ?? "Card details invalid"), {
                  details: error.details,
                }),
              )
            : resolve(token),
        );
      });
      return { transientToken };
    },
  };
}
