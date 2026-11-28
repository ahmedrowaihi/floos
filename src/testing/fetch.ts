import { object, toJson } from "../core/json.ts";
import type { JsonObject } from "../core/types.ts";

export interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: JsonObject;
}

export type Route = (request: RecordedRequest) => { status?: number; body: unknown } | undefined;

/** A `fetch` that answers from `route` and records every request, for gateway tests without a network. */
export function mockFetch(route: Route): typeof fetch & { requests: Array<RecordedRequest> } {
  const requests: Array<RecordedRequest> = [];
  const fetcher = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(urlOf(input));
    const request: RecordedRequest = {
      method: init.method ?? "GET",
      path: url.pathname,
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      body: {},
    };
    if (typeof init.body === "string") {
      request.body = object(toJson(JSON.parse(init.body)));
    }
    requests.push(request);
    const answer = route(request);
    if (!answer) {
      return new Response(JSON.stringify({ error: "no route" }), { status: 404 });
    }
    const status = answer.status ?? 200;
    if (typeof answer.body === "string") {
      return new Response(answer.body, { status });
    }
    return new Response(JSON.stringify(answer.body), { status });
  };
  return Object.assign(fetcher, { requests });
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") {
    return input;
  }
  if ("href" in input) {
    return input.href;
  }
  return input.url;
}
