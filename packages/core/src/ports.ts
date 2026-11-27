/**
 * The interfaces a platform implements. The core only talks to these, so it runs on Cloudflare,
 * in Node, or in a test with in-memory fakes.
 */
import type { Message } from "./message.js";

// ---------------------------------------------------------------- destinations

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** One request to a destination, produced by a handler. */
export interface Operation {
  method: HttpMethod;
  /** Path relative to the destination's base URL. */
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
  /**
   * What this write puts on a system that is also a source. When that system later reports
   * the change back, the echo check recognises it as the middleware's own write.
   */
  receipt?: Receipt;
}

export interface Receipt {
  source: string;
  type: string;
  key: string;
  /** The values written, by the field names the source uses in its messages. */
  fields: Record<string, unknown>;
}

/** What came back from one request. Either an HTTP response or a failure to get one. */
export type SendResult =
  | { kind: "response"; status: number; headers: Record<string, string>; body: string }
  | { kind: "network"; error: string }
  | { kind: "timeout"; error: string };

export interface Destination {
  name: string;
  /** Sends one operation. Never throws for a failed request: it returns what happened. */
  send(op: Operation, ctx: { idempotencyKey: string }): Promise<SendResult>;
  /** Overrides the default classification for this destination's responses. */
  classify?: (result: SendResult) => Classification | undefined;
  /** Whether the destination is reachable and correctly set up, for the `check` command. */
  check?: () => Promise<{ ok: boolean; detail: string }>;
}

export interface Classification {
  outcome: "success" | "temporary" | "permanent";
  /** Short and safe to log: a status and error codes, never record data. */
  reason: string;
  /** More context, such as the start of an error body. Kept on the dead letter only, never logged. */
  detail?: string;
  /** From a Retry-After header, in milliseconds. */
  retryAfterMs?: number;
}

// ---------------------------------------------------------------- handlers

export type HandlerResult =
  | { operations: Operation[] }
  | { unchanged: true; reason: string };

/**
 * The instruction card: turns a message into requests. It knows what the data means; the
 * courier knows only how to deliver it.
 *
 * Throw a PermanentHandlerError for a message that can never be delivered (a required value
 * is missing). Any other exception is a bug, and also sends the message to the dead letters
 * rather than retrying it forever.
 */
export type Handler = (message: Message) => Promise<HandlerResult> | HandlerResult;

export class PermanentHandlerError extends Error {}

export interface Route {
  name: string;
  source: string;
  type: string;
  destination: Destination;
  handler: Handler;
  /** What happens to the record's later messages after a dead letter. Default "continue". */
  onDead?: "continue" | "hold";
  /** Attempts before a temporary failure becomes a dead letter. Default 8. */
  maxAttempts?: number;
  /**
   * Payload fields compared with receipts for the echo check. Without them, a message is only
   * an echo when every field of the receipt matches.
   */
  echoFields?: string[];
}

// ---------------------------------------------------------------- storage

export interface Attempt {
  messageId: string;
  number: number;
  at: number;
  durationMs: number;
  outcome: "success" | "temporary" | "permanent";
  status: number | null;
  reason: string;
}

export interface DeadLetter {
  messageId: string;
  route: string;
  courierKey: string;
  reason: string;
  at: number;
  resolved: null | { action: "replayed" | "discarded"; by: string; at: number; note: string };
}

export interface Controls {
  /** Paused routes, or "*" for all, with who paused them and why. */
  paused: Record<string, { by: string; reason: string; at: number }>;
  /** Sources whose messages are recorded but not delivered while the window lasts. */
  suppressed: Record<string, { by: string; reason: string; from: number; until: number }>;
}

export interface Store {
  /** Stores messages whose id isn't stored yet. Returns the ids that were new. */
  insertMessages(messages: Message[]): Promise<string[]>;
  getMessage(id: string): Promise<Message | null>;
  /** Open messages for one record, oldest version first, then by arrival. */
  openMessages(courierKey: string): Promise<Message[]>;
  updateMessage(id: string, change: Partial<Pick<Message, "status" | "attempts" | "nextAttemptAt">>): Promise<void>;
  /** Drops payloads of finished messages received before `before`. Returns how many. */
  purgePayloads(before: number): Promise<number>;

  lastVersion(courierKey: string): Promise<string | null>;
  setLastVersion(courierKey: string, version: string): Promise<void>;

  getReceipt(courierKey: string): Promise<Record<string, unknown> | null>;
  setReceipt(courierKey: string, fields: Record<string, unknown>): Promise<void>;

  /** A record stopped by a dead letter on an `onDead: "hold"` route. */
  getHold(courierKey: string): Promise<string | null>;
  setHold(courierKey: string, messageId: string | null): Promise<void>;

  recordAttempt(attempt: Attempt): Promise<void>;
  attempts(messageId: string): Promise<Attempt[]>;

  addDeadLetter(dead: DeadLetter): Promise<void>;
  getDeadLetter(messageId: string): Promise<DeadLetter | null>;
  deadLetters(filter?: { route?: string; open?: boolean }): Promise<DeadLetter[]>;
  resolveDeadLetter(messageId: string, resolved: NonNullable<DeadLetter["resolved"]>): Promise<void>;

  getControls(): Promise<Controls>;
  setControls(controls: Controls): Promise<void>;

  /**
   * Records whose courier should be running but may have missed its wake-up: open messages
   * pending since before `now - graceMs`, or retries overdue by more than `graceMs`.
   * A safety sweep runs their couriers again; running one that's fine does no harm.
   */
  dueKeys(now: number, graceMs: number, limit: number): Promise<string[]>;
  /** Records with open messages, for waking couriers after a resume. */
  openKeys(limit: number): Promise<string[]>;

  /** Small named values the platform keeps between runs, such as alert state. */
  getSetting<T>(name: string): Promise<T | null>;
  setSetting(name: string, value: unknown): Promise<void>;

  /** Numbers the alert rules need. */
  stats(now: number): Promise<Stats>;
}

export interface Stats {
  /** Per source, when its last message arrived. */
  lastReceived: Record<string, number>;
  /** Arrival time of the oldest open message. */
  oldestOpenAt: number | null;
  openCount: number;
  /** Dead letters still unresolved. */
  openDeadLetters: number;
  /** Delivery attempts in the hour before `now`. */
  attemptsLastHour: { total: number; failed: number };
}

// ---------------------------------------------------------------- the rest

export interface Clock {
  now(): number;
}

/** A number in [0, 1), for retry jitter. */
export type Random = () => number;

/** One structured log line per call. Never put payload values in it. */
export type Logger = (entry: Record<string, unknown>) => void;

