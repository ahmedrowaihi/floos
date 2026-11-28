import type { Exchange } from "./types.ts";

export interface JsonResponse<T> {
  status: number;
  body: T;
  exchange: Exchange;
}

/** Gateway calls give up after this; the in-flight lease in `createPayments` must stay longer. */
export const REQUEST_TIMEOUT_MS = 30_000;

export async function sendJson<T>(
  fetcher: typeof fetch,
  operation: string,
  url: string,
  init: { method: string; headers: Record<string, string>; payload?: unknown },
): Promise<JsonResponse<T>> {
  const body = init.payload === undefined ? undefined : JSON.stringify(init.payload);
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
    body: parsed as T,
    exchange: {
      operation,
      request: init.payload,
      response: parsed,
      status: response.status,
      at: new Date().toISOString(),
    },
  };
}

/** Non-JSON bodies come back as `{ raw: text }`. */
function parseJson(text: string): unknown {
  if (!text) {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}
