import type { CardDriver } from "../checkout/driver.ts";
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
}

interface MpgsFormResponse {
  status: string;
  errors?: Record<string, string>;
}

declare const PaymentSession: {
  configure(config: unknown): void;
  updateSessionFromForm(type: "card"): void;
};

/** Card fields hosted by MPGS (`session.js`). Card data never touches your page or server. */
export function mpgsFields(options: MpgsFieldsOptions): CardDriver {
  let pending: PromiseWithResolvers<MpgsFormResponse> | undefined;

  return {
    gateway: "mpgs",

    async mount({ sessionId, scriptUrl }) {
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
            initialized: (response: MpgsFormResponse) =>
              response.status === "ok" ? resolve() : reject(new Error(`MPGS fields failed: ${response.status}`)),
            formSessionUpdate: (response: MpgsFormResponse) => pending?.resolve(response),
          },
        });
      });
    },

    async collect() {
      pending = Promise.withResolvers();
      PaymentSession.updateSessionFromForm("card");
      const response = await pending.promise;
      pending = undefined;
      if (response.status !== "ok") {
        throw Object.assign(new Error(`Card details invalid: ${response.status}`), {
          fields: response.errors,
        });
      }
      return {};
    },
  };
}
