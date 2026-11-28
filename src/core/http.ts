import type { Exchange } from "./types.ts";

export interface JsonResponse<T = any> {
  status: number;
  body: T;
  exchange: Exchange;
}

export async function sendJson<T = any>(
  fetcher: typeof fetch,
  operation: string,
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
): Promise<JsonResponse<T>> {
  const response = await fetcher(url, init);
  const text = await response.text();
  let body: any;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text };
  }
  return {
    status: response.status,
    body,
    exchange: {
      operation,
      request: init.body ? JSON.parse(init.body) : undefined,
      response: body,
      status: response.status,
      at: new Date().toISOString(),
    },
  };
}
