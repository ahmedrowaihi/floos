import { createPayments } from "../src/index.ts";
import { cybersource } from "../src/cybersource/index.ts";
import { memoryStore } from "../src/testing/index.ts";

const { CYBERSOURCE_MERCHANT_ID, CYBERSOURCE_KEY_ID, CYBERSOURCE_SHARED_SECRET } = process.env;
if (!CYBERSOURCE_MERCHANT_ID || !CYBERSOURCE_KEY_ID || !CYBERSOURCE_SHARED_SECRET) {
  throw new Error("Set CYBERSOURCE_MERCHANT_ID, CYBERSOURCE_KEY_ID and CYBERSOURCE_SHARED_SECRET");
}

const payments = createPayments({
  gateway: cybersource({
    merchantId: CYBERSOURCE_MERCHANT_ID,
    keyId: CYBERSOURCE_KEY_ID,
    sharedSecret: CYBERSOURCE_SHARED_SECRET,
    environment: "test",
    returnUrl: "http://localhost:5173/pay/return",
    targetOrigins: ["http://localhost:5173"],
  }),
  store: memoryStore(),
});

const payment = await payments.create({ orderId: "sandbox-1", amount: 10_000, currency: "SAR" });
let context: string | undefined;
if (payment.action?.type === "collect_card") {
  context = payment.action.data.captureContext;
}
const claims = context && JSON.parse(atob(context.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/")));
console.log({
  status: payment.status,
  clientLibrary: claims?.ctx?.[0]?.data?.clientLibrary,
  exchanges: payment.exchanges.map((e) => ({ operation: e.operation, status: e.status })),
});
