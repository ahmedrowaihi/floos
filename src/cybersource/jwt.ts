export interface CybersourceCredentials {
  merchantId: string;
  /** Shared secret key id from the Business Center. */
  keyId: string;
  /** Base64 shared secret from the Business Center. */
  sharedSecret: string;
}

const encoder = new TextEncoder();

// Uint8Array.prototype.toBase64 would replace this, but Node 24 doesn't ship it yet.
function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function base64url(input: string | Uint8Array): string {
  return base64(typeof input === "string" ? encoder.encode(input) : input)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** Builds the `Authorization: Bearer` JWT Cybersource requires for REST calls (shared secret, HS256). */
export async function signRequest(
  credentials: CybersourceCredentials,
  request: { method: string; host: string; path: string; body?: string },
  now: number = Date.now(),
): Promise<string> {
  const iat = Math.floor(now / 1000);
  const digest = request.body
    ? base64(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(request.body))))
    : undefined;
  const claims = {
    iat,
    exp: iat + 120,
    iss: credentials.merchantId,
    jti: crypto.randomUUID(),
    "request-host": request.host,
    "request-method": request.method.toLowerCase(),
    "request-resource-path": request.path,
    "v-c-jwt-version": "2",
    "v-c-merchant-id": credentials.merchantId,
    // JSON.stringify drops both when there is no body.
    digest,
    digestAlgorithm: digest && "SHA-256",
  };
  const header = { alg: "HS256", kid: credentials.keyId, typ: "JWT" };
  const input = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const secret = Uint8Array.from(atob(credentials.sharedSecret), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(input));
  return `${input}.${base64url(new Uint8Array(signature))}`;
}
