/**
 * Ordering by version. Messages about one record can arrive in any order; an older change must
 * never overwrite a newer one just because it arrived last.
 *
 * Versions are strings from the source. A version that reads as a date (an ISO timestamp,
 * Salesforce's `2026-11-26T10:37:45.000+0000`) or as a number is compared as such. Two versions
 * that can't be put in order are not treated as stale: refusing a change is worse than applying
 * one whose order is unknown, and the log records it.
 */

export function versionValue(version: string): number | null {
  const s = version.trim();
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  // Salesforce writes +0000; Date.parse wants +00:00.
  const iso = s.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  if (/^\d{4}-\d{2}-\d{2}/.test(iso)) {
    const t = Date.parse(iso);
    if (!Number.isNaN(t)) return t;
  }
  return null;
}

/** -1, 0 or 1, or null when the two can't be ordered. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 | null {
  if (a === b) return 0;
  const x = versionValue(a);
  const y = versionValue(b);
  if (x === null || y === null) return null;
  return x < y ? -1 : x > y ? 1 : 0;
}

export type StaleCheck = { stale: false; unordered?: true } | { stale: true; reason: string };

/** Whether a message's version is older than the last one delivered for its record. */
export function checkStale(version: string, lastDelivered: string | null): StaleCheck {
  if (lastDelivered === null) return { stale: false };
  const c = compareVersions(version, lastDelivered);
  if (c === null) return { stale: false, unordered: true };
  if (c < 0) return { stale: true, reason: `version ${version} is older than ${lastDelivered}, already delivered` };
  return { stale: false };
}

/** The newer of two versions; the incoming one when they can't be ordered. */
export function newerVersion(current: string | null, incoming: string): string {
  if (current === null) return incoming;
  const c = compareVersions(incoming, current);
  return c === null || c >= 0 ? incoming : current;
}

/** Sort order for open messages: oldest version first, unorderable ones by arrival. */
export function byVersionThenArrival(
  a: { version: string; receivedAt: number }, b: { version: string; receivedAt: number },
): number {
  const c = compareVersions(a.version, b.version);
  if (c !== null && c !== 0) return c;
  return a.receivedAt - b.receivedAt;
}
