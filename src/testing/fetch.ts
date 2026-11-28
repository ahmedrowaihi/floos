export interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: any;
}

export type Route = (request: RecordedRequest) => { status?: number; body: unknown } | undefined;

/** A `fetch` that answers from `route` and records every request, for gateway tests without a network. */
export function mockFetch(route: Route): typeof fetch & { requests: Array<RecordedRequest> } {
  const requests: Array<RecordedRequest> = [];
  const fetcher = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const request: RecordedRequest = {
      method: init.method ?? "GET",
      path: url.pathname,
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    };
    requests.push(request);
    const answer = route(request);
    if (!answer) {
      return new Response(JSON.stringify({ error: "no route" }), { status: 404 });
    }
    const body = typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body);
    return new Response(body, { status: answer.status ?? 200 });
  };
  return Object.assign(fetcher, { requests });
}
