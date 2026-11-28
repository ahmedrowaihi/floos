import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createPayments, FloosError, returnPage, toClient } from "../../src/index.ts";
import { mpgs } from "../../src/mpgs/index.ts";
import { memoryStore } from "../../src/testing/index.ts";

const env = process.env;
const port = Number(env.PORT ?? 5173);
const publicUrl = env.PUBLIC_URL ?? `http://localhost:${port}`;

const payments = createPayments({
  gateway: mpgs({
    baseUrl: env.MPGS_TEST_BASE_URL!,
    merchantId: env.MPGS_TEST_MERCHANT_ID!,
    password: env.MPGS_TEST_API_PASSWORD!,
    returnUrl: `${publicUrl}/pay/return`,
  }),
  store: memoryStore(),
});

const root = new URL("../../", import.meta.url);
const types: Record<string, string> = { ".html": "text/html", ".js": "text/javascript" };

async function readBody(req: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body;
}

function send(res: ServerResponse, status: number, body: string, type = "application/json") {
  res.writeHead(status, { "content-type": type }).end(body);
}

async function route(req: IncomingMessage, res: ServerResponse) {
  const { pathname } = new URL(req.url ?? "/", publicUrl);
  const id = /^\/pay\/(pay_\w+)$/.exec(pathname)?.[1];

  if (req.method === "GET" && (pathname === "/" || pathname.startsWith("/dist/"))) {
    let file = pathname.slice(1);
    if (pathname === "/") {
      file = "examples/mpgs-demo/index.html";
    }
    const type = types[file.slice(file.lastIndexOf("."))] ?? "application/octet-stream";
    return send(res, 200, await readFile(new URL(file, root), "utf8"), type);
  }
  if (req.method === "POST" && pathname === "/pay") {
    const payment = await payments.create({
      orderId: `demo-${Date.now()}`,
      amount: Number(env.AMOUNT ?? 15_000),
      currency: env.CURRENCY ?? "BHD",
    });
    return send(res, 200, JSON.stringify(toClient(payment)));
  }
  if (req.method === "POST" && pathname === "/pay/return") {
    return send(res, 200, returnPage(Object.fromEntries(new URLSearchParams(await readBody(req)))), "text/html");
  }
  if (req.method === "POST" && id) {
    const payment = await payments.advance(id, JSON.parse(await readBody(req)), {
      ipAddress: req.socket.remoteAddress,
      userAgent: req.headers["user-agent"],
      acceptHeader: req.headers.accept,
    });
    return send(res, 200, JSON.stringify(toClient(payment)));
  }
  if (req.method === "GET" && id) return send(res, 200, JSON.stringify(toClient(await payments.sync(id))));
  send(res, 404, JSON.stringify({ error: "not found" }));
}

createServer((req, res) =>
  route(req, res).catch((error: unknown) => {
    console.error(error);
    let status = 500;
    if (error instanceof FloosError && error.code !== "gateway_error") {
      status = 409;
    }
    let message = String(error);
    if (error instanceof Error) {
      message = error.message;
    }
    send(res, status, JSON.stringify({ error: message }));
  }),
).listen(port, env.HOST ?? "127.0.0.1", () => console.log(`floos MPGS demo on ${publicUrl}`));
