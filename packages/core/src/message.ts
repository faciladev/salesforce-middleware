/**
 * Messages: one change from one source, about one record.
 *
 * A message's id is built from what it is (`source:type:key:version`), not assigned when it
 * arrives. The same change received twice therefore has the same id and is stored once, and
 * the id doubles as the Idempotency-Key sent to the destination on every attempt.
 */

export interface IncomingMessage {
  /** What kind of record or event, such as `Contact` or `signup`. */
  type: string;
  /** Identifies the record at the source: a Salesforce id, an external id, an order number. */
  key: string;
  /**
   * When the change was made at the source, or any value that orders changes to the same
   * record. For Salesforce, the record's SystemModstamp.
   */
  version: string;
  /** The change itself. May be only ids, if the handler fetches the full record. */
  payload?: unknown;
}

export type MessageStatus =
  | "pending"
  | "retrying"
  | "delivered"
  | "unchanged"
  | "skipped_stale"
  | "skipped_echo"
  | "suppressed"
  | "dead"
  | "discarded";

/** Statuses a message can still leave. Everything else is final. */
export const OPEN_STATUSES: readonly MessageStatus[] = ["pending", "retrying"];

export interface Message extends IncomingMessage {
  id: string;
  source: string;
  status: MessageStatus;
  receivedAt: number;
  /** Delivery attempts since the message was received or last replayed. */
  attempts: number;
  /** When a retrying message is next due. */
  nextAttemptAt: number | null;
}

const PART = /^[^:\s][^:]*$/;

/** A message's id. Colons separate the parts, so a part may not contain one. */
export function messageId(source: string, m: Pick<IncomingMessage, "type" | "key" | "version">): string {
  return `${source}:${m.type}:${m.key}:${m.version}`;
}

/** The courier key: every message about the same record goes through the same courier. */
export function courierKey(source: string, type: string, key: string): string {
  return `${source}:${type}:${key}`;
}

export class InvalidMessage extends Error {}

/** Checks one incoming message's shape. Throws InvalidMessage naming the problem. */
export function validateIncoming(raw: unknown, index: number): IncomingMessage {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new InvalidMessage(`message ${index}: not an object`);
  }
  const m = raw as Record<string, unknown>;
  for (const field of ["type", "key", "version"] as const) {
    const v = m[field];
    if (typeof v !== "string" || v.trim() === "") {
      throw new InvalidMessage(`message ${index}: "${field}" must be a non-empty string`);
    }
    if (field !== "version" && !PART.test(v)) {
      throw new InvalidMessage(`message ${index}: "${field}" may not contain ":" or start with a space`);
    }
  }
  return {
    type: m.type as string,
    key: m.key as string,
    version: m.version as string,
    payload: m.payload,
  };
}
