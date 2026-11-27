/**
 * Request signatures, so each sender proves it holds its own secret.
 *
 * Header: `x-signature: t=<unix seconds>,v1=<hex>` where the hex is HMAC-SHA256 of
 * `<t>.<raw body>` under the sender's secret. The timestamp is part of what's signed, so an
 * old request can't be replayed with a fresh time, and anything older than the tolerance is
 * refused. Uses Web Crypto, available in Workers and in Node 20+.
 */

export const SIGNATURE_HEADER = "x-signature";
const DEFAULT_TOLERANCE_S = 300;
const encoder = new TextEncoder();

async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Builds the header value for a body. Senders and tests use this. */
export async function sign(secret: string, body: string, nowMs: number): Promise<string> {
  const t = Math.floor(nowMs / 1000);
  return `t=${t},v1=${await hmacHex(secret, `${t}.${body}`)}`;
}

export type SignatureCheck = { ok: true } | { ok: false; reason: string };

export async function verify(
  secret: string, header: string | null | undefined, body: string, nowMs: number,
  toleranceS = DEFAULT_TOLERANCE_S,
): Promise<SignatureCheck> {
  if (!secret) return { ok: false, reason: "no secret configured for this source" };
  if (!header) return { ok: false, reason: `missing ${SIGNATURE_HEADER} header` };
  const parts = Object.fromEntries(
    header.split(",").map((p) => p.trim().split("=", 2) as [string, string]),
  );
  const t = Number(parts.t);
  const v1 = parts.v1;
  if (!Number.isInteger(t) || !v1) return { ok: false, reason: "malformed signature header" };
  if (Math.abs(nowMs / 1000 - t) > toleranceS) return { ok: false, reason: "signature timestamp outside the allowed window" };
  const expected = await hmacHex(secret, `${t}.${body}`);
  return equalTime(expected, v1) ? { ok: true } : { ok: false, reason: "signature does not match" };
}

/** Compares without stopping at the first difference, so timing reveals nothing. */
export function equalTime(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
