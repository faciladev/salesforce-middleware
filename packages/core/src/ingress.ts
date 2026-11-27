/**
 * Receiving a batch: check the sender's signature, check every message, store the new ones.
 * Only after the messages are stored does the caller answer the sender, so nothing that was
 * acknowledged can be lost.
 *
 * Body: `{"messages": [{"type": "...", "key": "...", "version": "...", "payload": {...}}]}`
 */
import { courierKey, InvalidMessage, messageId, validateIncoming, type Message } from "./message.js";
import type { Clock, Logger, Store } from "./ports.js";
import type { RouteLookup } from "./courier.js";
import { verify } from "./signature.js";

export const MAX_BATCH = 500;

export interface ReceiveDeps {
  store: Store;
  routes: RouteLookup;
  clock: Clock;
  log: Logger;
  /** The signing secret for a source, or undefined if the source isn't known. */
  secret: (source: string) => string | undefined;
}

export type ReceiveResult =
  | { ok: true; accepted: number; duplicates: number; courierKeys: string[] }
  | { ok: false; status: 400 | 401 | 413 | 422; error: string };

export async function receive(
  source: string, body: string, signature: string | null, deps: ReceiveDeps,
): Promise<ReceiveResult> {
  const now = deps.clock.now();
  const secret = deps.secret(source);
  if (secret === undefined) return reject(deps, source, 401, `unknown source "${source}"`);
  const check = await verify(secret, signature, body, now);
  if (!check.ok) return reject(deps, source, 401, check.reason);

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return reject(deps, source, 400, "body is not valid JSON");
  }
  const list = (parsed as { messages?: unknown })?.messages;
  if (!Array.isArray(list)) return reject(deps, source, 400, 'body needs a "messages" array');
  if (list.length > MAX_BATCH) return reject(deps, source, 413, `at most ${MAX_BATCH} messages per request`);

  const messages: Message[] = [];
  try {
    list.forEach((raw, i) => {
      const m = validateIncoming(raw, i);
      messages.push({ ...m, source, id: messageId(source, m), status: "pending", receivedAt: now, attempts: 0, nextAttemptAt: null });
    });
  } catch (err) {
    if (err instanceof InvalidMessage) return reject(deps, source, 400, err.message);
    throw err;
  }

  const unrouted = [...new Set(messages.filter((m) => !deps.routes(source, m.type)).map((m) => m.type))];
  if (unrouted.length) {
    return reject(deps, source, 422, `no route for type(s): ${unrouted.join(", ")}. Nothing in this batch was stored.`);
  }

  // The same change twice in one batch is one message.
  const unique = [...new Map(messages.map((m) => [m.id, m])).values()];
  const inserted = new Set(await deps.store.insertMessages(unique));
  const keys = [...new Set(unique.filter((m) => inserted.has(m.id)).map((m) => courierKey(source, m.type, m.key)))];
  deps.log({ event: "received", at: now, source, accepted: inserted.size, duplicates: messages.length - inserted.size });
  return { ok: true, accepted: inserted.size, duplicates: messages.length - inserted.size, courierKeys: keys };
}

function reject(deps: ReceiveDeps, source: string, status: 400 | 401 | 413 | 422, error: string): ReceiveResult {
  deps.log({ event: "rejected", at: deps.clock.now(), source, status, error });
  return { ok: false, status, error };
}
