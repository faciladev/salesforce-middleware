/**
 * What a person does: replay or discard a dead letter, pause and resume delivery, suppress a
 * source during a bulk load. Every action records who took it and why.
 */
import { courierKey } from "./message.js";
import type { Clock, Logger, Store } from "./ports.js";

export class ControlError extends Error {}

interface Who { by: string; note: string }

/**
 * Sends a dead letter through again. It goes back in line for its record and passes the same
 * checks as any message, so if a newer version was delivered meanwhile it's skipped as stale.
 * Returns the courier key to run.
 */
export async function replay(store: Store, clock: Clock, log: Logger, messageId: string, who: Who): Promise<string> {
  const { dead, key } = await openDead(store, messageId);
  await store.updateMessage(messageId, { status: "pending", attempts: 0, nextAttemptAt: null });
  await store.resolveDeadLetter(messageId, { action: "replayed", by: who.by, at: clock.now(), note: who.note });
  if ((await store.getHold(key)) === messageId) await store.setHold(key, null);
  log({ event: "replayed", at: clock.now(), messageId, route: dead.route, by: who.by, note: who.note });
  return key;
}

/** Gives up on a dead letter for good. Returns the courier key, which may now be free to run. */
export async function discard(store: Store, clock: Clock, log: Logger, messageId: string, who: Who): Promise<string> {
  if (!who.note.trim()) throw new ControlError("say why the message is being discarded");
  const { dead, key } = await openDead(store, messageId);
  await store.updateMessage(messageId, { status: "discarded", nextAttemptAt: null });
  await store.resolveDeadLetter(messageId, { action: "discarded", by: who.by, at: clock.now(), note: who.note });
  if ((await store.getHold(key)) === messageId) await store.setHold(key, null);
  log({ event: "discarded", at: clock.now(), messageId, route: dead.route, by: who.by, note: who.note });
  return key;
}

async function openDead(store: Store, messageId: string) {
  const dead = await store.getDeadLetter(messageId);
  if (!dead) throw new ControlError(`no dead letter for message ${messageId}`);
  if (dead.resolved) throw new ControlError(`message ${messageId} was already ${dead.resolved.action} by ${dead.resolved.by}`);
  const message = await store.getMessage(messageId);
  if (!message) throw new ControlError(`message ${messageId} not found`);
  return { dead, key: courierKey(message.source, message.type, message.key) };
}

/** Stops delivery for a route, or every route with "*". Messages keep arriving and wait. */
export async function pause(store: Store, clock: Clock, log: Logger, route: string, who: { by: string; reason: string }) {
  if (!who.reason.trim()) throw new ControlError("say why delivery is paused");
  const controls = await store.getControls();
  controls.paused[route] = { by: who.by, reason: who.reason, at: clock.now() };
  await store.setControls(controls);
  log({ event: "paused", at: clock.now(), route, by: who.by, reason: who.reason });
}

export async function resume(store: Store, clock: Clock, log: Logger, route: string, by: string) {
  const controls = await store.getControls();
  if (!controls.paused[route]) throw new ControlError(`${route === "*" ? "delivery" : `route ${route}`} isn't paused`);
  delete controls.paused[route];
  await store.setControls(controls);
  log({ event: "resumed", at: clock.now(), route, by });
}

/**
 * Messages from `source` that arrive before `until` are recorded as suppressed and never
 * delivered. For bulk loads whose changes aren't meant to reach the destination.
 */
export async function suppress(
  store: Store, clock: Clock, log: Logger, source: string, until: number, who: { by: string; reason: string },
) {
  const now = clock.now();
  if (!who.reason.trim()) throw new ControlError("say why the source is suppressed");
  if (until <= now) throw new ControlError("the suppress window must end in the future");
  if (until - now > 7 * 24 * 3600 * 1000) throw new ControlError("a suppress window can last at most 7 days");
  const controls = await store.getControls();
  controls.suppressed[source] = { by: who.by, reason: who.reason, from: now, until };
  await store.setControls(controls);
  log({ event: "suppressed", at: now, source, until, by: who.by, reason: who.reason });
}

export async function unsuppress(store: Store, clock: Clock, log: Logger, source: string, by: string) {
  const controls = await store.getControls();
  if (!controls.suppressed[source]) throw new ControlError(`source ${source} isn't suppressed`);
  delete controls.suppressed[source];
  await store.setControls(controls);
  log({ event: "unsuppressed", at: clock.now(), source, by });
}
