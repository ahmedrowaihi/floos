import { toJson } from "./json.ts";
import type { Exchange, Json } from "./types.ts";

export interface JsonResponse {
  status: number;
  /** The parsed body; a non-JSON body comes back as `{ raw: text }`. */
  body: Json;
  /** The body as sent, for gateways that answer with plain text. */
  text: string;
  exchange: Exchange;
}

/** Gateway calls give up after this; the in-flight lease in `createPayments` must stay longer. */
export const REQUEST_TIMEOUT_MS = 30_000;

export async function sendJson(
  fetcher: typeof fetch,
  operation: string,
  url: string,
  init: { method: string; headers: Record<string, string>; payload?: unknown },
): Promise<JsonResponse> {
  let body: string | undefined;
  if (init.payload !== undefined) {
    body = JSON.stringify(init.payload);
  }
  const response = await fetcher(url, {
    method: init.method,
    headers: init.headers,
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  const parsed = parseJson(text);
  return {
    status: response.status,
    body: parsed,
    text,
    exchange: {
      operation,
      request: init.payload,
      response: parsed,
      status: response.status,
      at: new Date().toISOString(),
    },
  };
}

function parseJson(text: string): Json {
  if (!text) {
    return {};
  }
  try {
    return toJson(JSON.parse(text)) ?? {};
  } catch {
    return { raw: text };
  }
}
