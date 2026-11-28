import type { Payment, Step } from "./types.ts";

/** The step for a charge the gateway approved: captured, or authorized for a later capture. */
export function approved(payment: Payment): Step {
  if (payment.capture === "auto") {
    return { status: "captured" };
  }
  return { status: "authorized" };
}
