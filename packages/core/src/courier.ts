/**
 * The courier for one record: works through that record's open messages, one at a time,
 * oldest version first.
 *
 * For each message: suppressed? stale? an echo of our own write? Then the route's handler turns
 * it into requests, and each request is sent with an idempotency key that stays the same on
 * every attempt. A temporary failure schedules a retry and stops the record here, so later
 * messages wait their turn. A permanent failure becomes a dead letter.
 *
 * `runCourier` returns when the courier should run again (a retry is due), or null when there's
 * nothing left. The platform decides how to wake it: a Durable Object alarm on Cloudflare, a
 * timer or a job queue elsewhere.
 */
import { retryDelay } from "./backoff.js";
import { classify } from "./classify.js";
import { courierKey, type Message, type MessageStatus } from "./message.js";
import { checkStale, newerVersion } from "./ordering.js";
import {
  PermanentHandlerError,
  type Classification, type Clock, type Logger, type Operation, type Random, type Receipt,
  type Route, type SendResult, type Store,
} from "./ports.js";

export const DEFAULT_MAX_ATTEMPTS = 8;

export type RouteLookup = (source: string, type: string) => Route | undefined;

export interface CourierDeps {
  store: Store;
  routes: RouteLookup;
  clock: Clock;
  random: Random;
  log: Logger;
}

export interface CourierRun {
  /** Messages that reached a final status in this run. */
  finished: number;
  /** When to run again for a retry, or null. */
  wakeAt: number | null;
  /** Why the courier stopped without finishing, if it did. */
  blocked?: "paused" | "held";
}

export async function runCourier(key: string, deps: CourierDeps): Promise<CourierRun> {
  const { store, clock } = deps;
  let finished = 0;

  if (await store.getHold(key)) return { finished, wakeAt: null, blocked: "held" };

  for (const message of await store.openMessages(key)) {
    const route = deps.routes(message.source, message.type);
    const controls = await store.getControls();
    if (route && (controls.paused["*"] || controls.paused[route.name])) {
      return { finished, wakeAt: null, blocked: "paused" };
    }
    if (message.status === "retrying" && message.nextAttemptAt !== null && message.nextAttemptAt > clock.now()) {
      return { finished, wakeAt: message.nextAttemptAt };
    }

    const result = await deliverOne(message, route, controls.suppressed[message.source], deps);
    if (result.status === "retrying") return { finished, wakeAt: result.nextAttemptAt };
    finished++;
    if (result.status === "dead" && route?.onDead === "hold") {
      await store.setHold(key, message.id);
      return { finished, wakeAt: null, blocked: "held" };
    }
  }
  return { finished, wakeAt: null };
}

type DeliveryResult =
  | { status: Exclude<MessageStatus, "retrying" | "pending"> }
  | { status: "retrying"; nextAttemptAt: number };

async function deliverOne(
  message: Message,
  route: Route | undefined,
  suppression: { from: number; until: number } | undefined,
  deps: CourierDeps,
): Promise<DeliveryResult> {
  const { store, clock, log } = deps;
  const key = courierKey(message.source, message.type, message.key);
  const base = { event: "outcome", messageId: message.id, courierKey: key, route: route?.name ?? null };

  const finish = async (status: Exclude<MessageStatus, "retrying" | "pending">, reason: string, extra: Record<string, unknown> = {}) => {
    await store.updateMessage(message.id, { status, nextAttemptAt: null, ...("attempts" in extra ? { attempts: extra.attempts as number } : {}) });
    log({ ...base, at: clock.now(), outcome: status, reason, ...extra });
    return { status } as const;
  };

  if (!route) {
    await addDead(message, "(no route)", key, `no route for ${message.source}/${message.type}`, deps);
    return finish("dead", "no route for this source and type");
  }

  if (suppression && message.receivedAt >= suppression.from && message.receivedAt <= suppression.until) {
    return finish("suppressed", `source suppressed until ${new Date(suppression.until).toISOString()}`);
  }

  const stale = checkStale(message.version, await store.lastVersion(key));
  if (stale.stale) return finish("skipped_stale", stale.reason);

  if (isEcho(await store.getReceipt(key), message.payload, route.echoFields)) {
    return finish("skipped_echo", "matches what the middleware itself last wrote to this record");
  }

  let operations: Operation[];
  try {
    const handled = await route.handler(message);
    if ("unchanged" in handled) {
      await store.setLastVersion(key, newerVersion(await store.lastVersion(key), message.version));
      return finish("unchanged", handled.reason);
    }
    operations = handled.operations;
  } catch (err) {
    const reason = err instanceof PermanentHandlerError
      ? `cannot be delivered: ${err.message}`
      : `handler failed: ${err instanceof Error ? err.message : String(err)}`;
    const attempts = message.attempts + 1;
    await store.recordAttempt({ messageId: message.id, number: attempts, at: clock.now(), durationMs: 0, outcome: "permanent", status: null, reason });
    await addDead(message, route.name, key, reason, deps);
    return finish("dead", reason, { attempts });
  }

  const attempt = message.attempts + 1;
  const started = clock.now();
  const receipts: Receipt[] = [];
  let lastStatus: number | null = null;

  for (const [i, op] of operations.entries()) {
    const idempotencyKey = operations.length > 1 ? `${message.id}#${i + 1}` : message.id;
    const sent: SendResult = await route.destination.send(op, { idempotencyKey });
    const verdict: Classification = route.destination.classify?.(sent) ?? classify(sent, clock.now());
    lastStatus = sent.kind === "response" ? sent.status : null;

    if (verdict.outcome === "success") {
      if (op.receipt) receipts.push(op.receipt);
      continue;
    }

    const durationMs = clock.now() - started;
    await store.recordAttempt({ messageId: message.id, number: attempt, at: started, durationMs, outcome: verdict.outcome, status: lastStatus, reason: verdict.reason });
    const maxAttempts = route.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;

    if (verdict.outcome === "temporary" && attempt < maxAttempts) {
      const nextAttemptAt = clock.now() + retryDelay(attempt, deps.random, verdict.retryAfterMs);
      await store.updateMessage(message.id, { status: "retrying", attempts: attempt, nextAttemptAt });
      log({ ...base, at: clock.now(), outcome: "retrying", attempt, status: lastStatus, reason: verdict.reason, durationMs, nextAttemptAt });
      return { status: "retrying", nextAttemptAt };
    }

    const reason = verdict.outcome === "temporary"
      ? `gave up after ${attempt} attempts: ${verdict.reason}`
      : verdict.reason;
    await addDead(message, route.name, key, verdict.detail ? `${reason}: ${verdict.detail}` : reason, deps);
    return finish("dead", reason, { attempts: attempt, attempt, status: lastStatus, durationMs });
  }

  const durationMs = clock.now() - started;
  await store.recordAttempt({ messageId: message.id, number: attempt, at: started, durationMs, outcome: "success", status: lastStatus, reason: "delivered" });
  await store.setLastVersion(key, newerVersion(await store.lastVersion(key), message.version));
  for (const r of receipts) await store.setReceipt(courierKey(r.source, r.type, r.key), r.fields);
  return finish("delivered", `${operations.length} request(s) sent`, { attempts: attempt, attempt, status: lastStatus, durationMs });
}

async function addDead(message: Message, route: string, key: string, reason: string, deps: CourierDeps) {
  await deps.store.addDeadLetter({ messageId: message.id, route, courierKey: key, reason, at: deps.clock.now(), resolved: null });
}

/**
 * Whether a message only reports back what the middleware itself wrote. Every compared field
 * must be present in the payload and equal to the receipt; with nothing to compare, it isn't
 * an echo. Blank, null and missing count as the same value.
 */
export function isEcho(receipt: Record<string, unknown> | null, payload: unknown, fields?: string[]): boolean {
  if (!receipt || typeof payload !== "object" || payload === null) return false;
  const p = payload as Record<string, unknown>;
  const names = fields ?? Object.keys(receipt);
  if (names.length === 0) return false;
  return names.every((f) => f in p && same(p[f], receipt[f]));
}

function same(a: unknown, b: unknown): boolean {
  const norm = (v: unknown) => (v === undefined || v === null || v === "" ? null : v);
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}
