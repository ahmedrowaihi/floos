# floos

Accept card payments in your TypeScript app directly through your bank's gateway (MPGS, Cybersource).

floos connects your TypeScript app directly to your bank's card gateway: Mastercard's MPGS, or Visa's Cybersource (experimental). It covers secure card fields, 3-D Secure (the OTP step), capture, refunds, voids and webhooks, and makes every payment safe to retry, so a timeout never charges twice. No hosted service, no PSP in the middle: your app, your database, your UI, your bank.

> Status: **alpha** (`0.1.0-alpha.0`). APIs may change before 1.0. The flows are built from the gateways' official docs and covered by offline tests. They have not yet run against a live gateway. Cybersource support is **experimental**: its self-serve sandbox signup currently fails, so its signing, fields and statuses are unverified.

## What you need

A merchant account from your bank with online card acceptance, plus the gateway credentials it gives you:

| Gateway                    | Credentials                                        | Banks (from their own pages)   |
| -------------------------- | -------------------------------------------------- | ------------------------------ |
| MPGS                       | Merchant ID, API password, your bank's gateway URL | Al Rajhi, SAB, and most others |
| Cybersource (experimental) | Merchant ID, shared secret key ID and secret       | SAB, Al Rajhi                  |

## Server

```ts
import { createPayments, returnPage, toClient } from "floos";
import { mpgs } from "floos/mpgs";

const payments = createPayments({
  gateway: mpgs({
    merchantId: env.MPGS_MERCHANT_ID,
    password: env.MPGS_PASSWORD,
    baseUrl: "https://test-gateway.mastercard.com",
    returnUrl: "https://shop.example/pay/return",
  }),
  store, // your database, see "Storage"
});

// Your routes, your auth, your cart. The amount always comes from the server.
app.post("/pay", async (c) => {
  const cart = await getCart(c);
  const payment = await payments.create({ orderId: cart.id, amount: cart.total, currency: "SAR" });
  return c.json(toClient(payment));
});

// The browser sends back `{ step, data }`; a repeated request for an old step gets a conflict.
app.post("/pay/:id", async (c) => {
  const payment = await payments.advance(c.req.param("id"), await c.req.json(), {
    ipAddress: c.req.header("cf-connecting-ip"),
    userAgent: c.req.header("user-agent"),
    acceptHeader: c.req.header("accept"),
  });
  return c.json(toClient(payment));
});

// While the bank is still deciding, the checkout asks for the latest status.
app.get("/pay/:id", async (c) => c.json(toClient(await payments.sync(c.req.param("id")))));

// The bank posts the 3-D Secure result here, inside a frame on your checkout.
app.post("/pay/return", async (c) => c.html(returnPage(Object.fromEntries(await c.req.formData()))));
```

Amounts are integers in the currency's minor unit: `10_000` is 100.00 SAR, `1_500` is 1.500 KWD.

Later, from your admin or jobs:

```ts
await payments.capture(id, amount); // for capture: "manual"
await payments.refund(id, amount);
await payments.void(id);
await payments.sync(id); // re-read the real status from the gateway
```

## Browser

`floos/checkout` is a small store with no UI. You own the markup and styles; the card number and CVV are iframes hosted by the gateway, mounted into your elements.

```ts
import { createCheckout, view } from "floos/checkout";
import { mpgsFields } from "floos/mpgs/browser";

const checkout = createCheckout({
  driver: mpgsFields({
    fields: { number: "#number", securityCode: "#cvc", expiryMonth: "#month", expiryYear: "#year" },
    appearance: { focus: { color: "#111" }, placeholder: { color: "#999" } },
  }),
  frames: document.querySelector("#three-ds")!,
  submit: (input) => fetch(`/pay/${paymentId}`, { method: "POST", body: JSON.stringify(input) }).then((r) => r.json()),
  refresh: () => fetch(`/pay/${paymentId}`).then((r) => r.json()),
});

checkout.subscribe(() => {
  const state = checkout.getSnapshot(); // { status, payment, error, fields, brand }
  const { canPay, busy, error } = view(state);
  payButton.disabled = !canPay;
  form.toggleAttribute("aria-busy", busy);
  numberBox.classList.toggle("invalid", Boolean(state.fields.number?.error));
  brandIcon.src = `/brands/${state.brand ?? "card"}.svg`;
  message.textContent = error ?? "";
});
checkout.start(await fetch("/pay", { method: "POST" }).then((r) => r.json()));
payButton.onclick = () => checkout.pay();
```

- `fields` holds what each hosted field reports as the shopper types: `{ empty, valid, focused, error? }`. `brand` is the detected card brand.
- `view(state)` derives what most forms render: `canPay`, `busy`, `challenge`, `done` and `error`.
- `appearance` styles the text inside the gateway's fields by state (`base`, `focus`, `hover`, `placeholder`, `valid`, `invalid`, as kebab-case CSS). MPGS supports `focus`, `hover` and `placeholder`; Microform supports text properties only and adds `flex-microform-*` classes to your containers. Style the containers themselves with your own CSS.

The browser modules target Baseline 2024 (Chrome 119, Firefox 121, Safari 17.4 and later).

In React, read it with `useSyncExternalStore(checkout.subscribe, checkout.getSnapshot)`; any framework with subscriptions works the same way.

Statuses: `idle` → `loading` → `ready` → `submitting` → `authenticating` / `challenge` → `succeeded` or `failed`.

The checkout's behaviour is one pure function, `update(state, event) → [state, effects]`, exported for tests and custom runners. `createCheckout` runs its effects: mounting fields, rendering frames, calling `submit` and `refresh`.

For Cybersource (experimental), use `cybersource` from `floos/cybersource` and `cybersourceFields({ number, securityCode, expiry })` from `floos/cybersource/browser`. Pass `region: "sa"` to use the Saudi data centre. If you have a Cybersource test account, `node scripts/cybersource-sandbox.ts` (Node 22.18+, which runs TypeScript directly; with `CYBERSOURCE_MERCHANT_ID`, `CYBERSOURCE_KEY_ID` and `CYBERSOURCE_SHARED_SECRET` set) checks request signing against it.

## Storage

floos never owns your database. Implement three functions; `update` must be a compare-and-set on `version`:

```ts
const store: Store = {
  get: (id) => db.payment.find(id),
  insert: (payment) => db.payment.insert(payment),
  // UPDATE payments SET data = $1, version = $2 WHERE id = $3 AND version = $4
  update: async (payment, expectedVersion) => (await db.payment.updateWhere(payment, expectedVersion)) === 1,
};
```

Before every gateway call the payment is moved to `processing` with that check, so a double click or a retried request gets a `conflict` error instead of a second charge. If the gateway doesn't answer, the payment stays `processing` with `payment.pending` naming the operation, and can't be retried blindly; call `payments.sync(id)` to read what the bank actually did.

Every payment keeps the raw gateway requests and responses in `payment.exchanges` for reconciliation.

## Webhooks

MPGS doesn't guarantee webhook delivery, so floos treats a webhook as a hint to re-check:

```ts
import { parseMpgsWebhook } from "floos/mpgs";

app.post("/webhooks/mpgs", async (c) => {
  const { paymentId } = await parseMpgsWebhook(c.req.raw, env.MPGS_NOTIFICATION_SECRET);
  await payments.sync(paymentId);
  return c.body(null, 200);
});
```

## Testing your app

`floos/testing` has `memoryStore()`, `fakeGateway()` and `mockFetch()` for tests without a network.

## Trying it against MPGS

`examples/mpgs-demo` is a small checkout page and server built on floos, and `e2e/mpgs.spec.ts` drives it in a browser: it pays with Mastercard's test card `5123450000000008` and completes the ACS Emulator challenge. It needs a `TEST` merchant profile from your bank:

```sh
export MPGS_TEST_BASE_URL=https://your-bank.gateway.mastercard.com
export MPGS_TEST_MERCHANT_ID=TEST...
export MPGS_TEST_API_PASSWORD=...
pnpm build && node examples/mpgs-demo/server.ts   # open http://localhost:5173
pnpm e2e                                          # or run the browser test
```

Without these variables `pnpm e2e` skips. Set `PUBLIC_URL` if the bank must reach the 3-D Secure return page from outside your machine.

## Security

Card numbers and CVVs never reach your server: they are typed into iframes hosted by the gateway. Report vulnerabilities privately, see [SECURITY.md](SECURITY.md).

## Development

```sh
pnpm install
pnpm check   # format, lint, types (Vite+)
pnpm test
pnpm build   # also runs publint and Are The Types Wrong
```

<sub>Inspired: [fidraq](https://github.com/fidraq/fidraq)</sub>
