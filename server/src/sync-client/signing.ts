// Canonical JSON + SHA-256 content hashes + HMAC-SHA256 request signing.
// Uses WebCrypto (globalThis.crypto.subtle) so the same code runs in Node
// 20+, browsers, and edge runtimes without Node-specific imports.

/** Deterministic JSON: object keys sorted recursively. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
    .join(",")}}`;
}

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return toHex(digest);
}

export async function contentHash(value: unknown): Promise<string> {
  return sha256Hex(canonicalJson(value));
}

/**
 * Backend contract (sync-backend README, authoritative):
 *   signing_key = SHA-256(raw_key) bytes
 *   signature   = hex(HMAC-SHA256(signing_key, `${timestamp_seconds}.${raw_body}`))
 *   headers: x-install-id, x-timestamp (unix seconds), x-signature (bare hex)
 * The server stores only SHA-256(raw_key), enforces a ±300s timestamp
 * window, and rejects a reused signature with 409 replay_detected — so a
 * retry must re-sign with a fresh timestamp (see client backoff floor).
 */
export async function signRequest(
  rawKey: string,
  timestampSeconds: number,
  body: string,
): Promise<string> {
  const enc = new TextEncoder();
  const signingKey = await crypto.subtle.digest("SHA-256", enc.encode(rawKey));
  const key = await crypto.subtle.importKey(
    "raw",
    signingKey,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    enc.encode(`${timestampSeconds}.${body}`),
  );
  return toHex(sig);
}

export interface SignedHeaders {
  [key: string]: string;
  "content-type": "application/json";
  "x-install-id": string;
  "x-timestamp": string;
  "x-signature": string;
}

export async function signedHeaders(
  installId: string,
  rawKey: string,
  body: string,
  now: Date,
): Promise<SignedHeaders> {
  const timestampSeconds = Math.floor(now.getTime() / 1000);
  return {
    "content-type": "application/json",
    "x-install-id": installId,
    "x-timestamp": String(timestampSeconds),
    "x-signature": await signRequest(rawKey, timestampSeconds, body),
  };
}
