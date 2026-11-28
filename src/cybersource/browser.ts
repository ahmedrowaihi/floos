import type { CardDriver } from "../checkout/driver.ts";
import { loadScript } from "../core/script.ts";

export interface CybersourceFieldsOptions {
  /** Host-owned containers that receive the secure Microform iframes. */
  number: string | HTMLElement;
  securityCode: string | HTMLElement;
  /** Expiry is collected by your own inputs; Microform only hosts number and CVV. */
  expiry: () => { month: string; year: string };
  styles?: Record<string, unknown>;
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

function decodeContext(captureContext: string): {
  clientLibrary: string;
  clientLibraryIntegrity?: string;
} {
  const payload = captureContext.split(".")[1] ?? "";
  const json = JSON.parse(atob(payload.replaceAll("-", "+").replaceAll("_", "/")));
  const data = json.ctx?.[0]?.data;
  if (!data?.clientLibrary) {
    throw new Error("Capture context has no client library");
  }
  return data;
}

/** Cybersource Microform v2 card fields. The library URL and integrity hash come from the capture context. */
export function cybersourceFields(options: CybersourceFieldsOptions): CardDriver {
  let microform: Microform | undefined;

  return {
    gateway: "cybersource",

    async mount(data) {
      const captureContext = data.captureContext!;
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
