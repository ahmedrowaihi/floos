import { object, text, toJson } from "./json.ts";
import type { JsonObject } from "./types.ts";

const marker = "floos";

/**
 * HTML for the page your 3-D Secure return URL responds with. The bank posts the challenge
 * result into a frame on your checkout; this page hands those fields to `floos/checkout`.
 *
 * ```ts
 * app.post("/pay/return", async (c) => c.html(returnPage(Object.fromEntries(await c.req.formData()))))
 * ```
 */
export function returnPage(fields: Record<string, FormDataEntryValue>): string {
  const data = Object.fromEntries(Object.entries(fields).filter(([, value]) => typeof value === "string"));
  const json = JSON.stringify({ [marker]: "return", fields: data }).replaceAll("<", String.raw`\u003c`);
  return `<!doctype html><meta charset="utf-8"><script>window.top.postMessage(${json}, location.origin)</script>`;
}

/** The fields a `returnPage` posted, or `undefined` for any other message. */
export function readReturnMessage(data: unknown): JsonObject | undefined {
  const message = toJson(data);
  if (text(message, marker) !== "return") {
    return undefined;
  }
  return object(message, "fields");
}
