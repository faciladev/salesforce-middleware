/**
 * Is a failure worth retrying? A temporary failure (the other side is busy, the network blinked)
 * goes away on its own. A permanent one (the message is wrong) returns the same answer forever,
 * so retrying it only hides the problem.
 */
import type { Classification, SendResult } from "./ports.js";

/** Salesforce error codes that clear up on their own. */
export const SALESFORCE_TEMPORARY = new Set([
  "UNABLE_TO_LOCK_ROW",
  "REQUEST_LIMIT_EXCEEDED",
  "SERVER_UNAVAILABLE",
  "INVALID_SESSION_ID",
  "QUERY_TIMEOUT",
  "TXN_SECURITY_METERING_ERROR",
]);

/** Retry-After as seconds or an HTTP date, in milliseconds from now. */
export function parseRetryAfter(value: string | undefined, nowMs: number): number | undefined {
  if (!value) return undefined;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : Math.max(0, t - nowMs);
}

/** Error codes in a Salesforce REST error body: `[{"errorCode": "...", "message": "..."}]`. */
export function salesforceErrorCodes(body: string): string[] {
  try {
    const parsed: unknown = JSON.parse(body);
    const items = Array.isArray(parsed) ? parsed : [parsed];
    return items
      .map((e) => (e && typeof e === "object" ? (e as Record<string, unknown>).errorCode : undefined))
      .filter((c): c is string => typeof c === "string");
  } catch {
    return [];
  }
}

export function classify(result: SendResult, nowMs: number): Classification {
  if (result.kind === "network") return { outcome: "temporary", reason: `network error: ${result.error}` };
  if (result.kind === "timeout") return { outcome: "temporary", reason: `timed out: ${result.error}` };

  const { status } = result;
  const retryAfterMs = parseRetryAfter(header(result.headers, "retry-after"), nowMs);
  if (status >= 200 && status < 300) return { outcome: "success", reason: `${status}` };

  const codes = salesforceErrorCodes(result.body);
  const label = codes.length ? `${status} ${codes.join(", ")}` : `${status}`;
  if (codes.some((c) => SALESFORCE_TEMPORARY.has(c))) {
    return withRetryAfter({ outcome: "temporary", reason: label }, retryAfterMs);
  }
  if (status === 408 || status === 425 || status === 429 || status >= 500) {
    return withRetryAfter({ outcome: "temporary", reason: label }, retryAfterMs);
  }
  const detail = snippet(result.body);
  return detail ? { outcome: "permanent", reason: label, detail } : { outcome: "permanent", reason: label };
}

function withRetryAfter(c: Classification, retryAfterMs: number | undefined): Classification {
  return retryAfterMs === undefined ? c : { ...c, retryAfterMs };
}

function header(headers: Record<string, string>, name: string): string | undefined {
  const hit = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return hit === undefined ? undefined : headers[hit];
}

/** The start of an error body, kept on the dead letter. It may echo record data, so it's never logged. */
function snippet(body: string): string {
  return body.replace(/\s+/g, " ").trim().slice(0, 300);
}
