/**
 * Alerts: rules over a few numbers, and when to send. Both are pure functions, so the platform
 * only has to run them on a schedule and post what they return.
 *
 * Four rules:
 *   silence       a source has sent nothing for 3 × its usual gap
 *   lag           the oldest undelivered message is older than `maxLagMs`
 *   dead letters  dead letters are waiting for a person
 *   failure rate  too many attempts failed in the last hour
 *
 * A firing alert is sent once, repeated at most every `repeatMs` while it lasts, and followed by
 * a "resolved" message when it stops.
 */
import type { Stats } from "./ports.js";

const MINUTE = 60_000;

export interface AlertConfig {
  /** Per source, how often it normally sends. Sources not listed aren't watched for silence. */
  expectedEvery: Record<string, number>;
  maxLagMs?: number;
  maxFailureRate?: number;
  /** The failure rate is only judged over at least this many attempts. */
  minAttemptsForRate?: number;
  repeatMs?: number;
}

export interface Condition {
  id: string;
  rule: "silence" | "lag" | "dead_letters" | "failure_rate";
  message: string;
}

export function evaluate(stats: Stats, now: number, cfg: AlertConfig): Condition[] {
  const out: Condition[] = [];
  for (const [source, every] of Object.entries(cfg.expectedEvery)) {
    const last = stats.lastReceived[source];
    if (last === undefined) continue; // nothing to compare against yet
    if (now - last > 3 * every) {
      out.push({
        id: `silence:${source}`, rule: "silence",
        message: `No messages from ${source} for ${duration(now - last)} (it usually sends every ${duration(every)}).`,
      });
    }
  }
  const maxLag = cfg.maxLagMs ?? 15 * MINUTE;
  if (stats.oldestOpenAt !== null && now - stats.oldestOpenAt > maxLag) {
    out.push({
      id: "lag", rule: "lag",
      message: `${stats.openCount} message(s) waiting; the oldest arrived ${duration(now - stats.oldestOpenAt)} ago.`,
    });
  }
  if (stats.openDeadLetters > 0) {
    out.push({
      id: "dead_letters", rule: "dead_letters",
      message: `${stats.openDeadLetters} dead letter(s) waiting for a person.`,
    });
  }
  const { total, failed } = stats.attemptsLastHour;
  const minAttempts = cfg.minAttemptsForRate ?? 20;
  const maxRate = cfg.maxFailureRate ?? 0.2;
  if (total >= minAttempts && failed / total > maxRate) {
    out.push({
      id: "failure_rate", rule: "failure_rate",
      message: `${failed} of ${total} delivery attempts failed in the last hour (${Math.round((failed / total) * 100)}%).`,
    });
  }
  return out;
}

export type AlertState = Record<string, { since: number; lastSentAt: number; message: string }>;

export interface Notification {
  kind: "firing" | "resolved";
  id: string;
  message: string;
}

export function transitions(
  conditions: Condition[], previous: AlertState, now: number, cfg: Pick<AlertConfig, "repeatMs">,
): { notifications: Notification[]; state: AlertState } {
  const repeat = cfg.repeatMs ?? 60 * MINUTE;
  const state: AlertState = {};
  const notifications: Notification[] = [];
  for (const c of conditions) {
    const before = previous[c.id];
    if (!before || now - before.lastSentAt >= repeat) {
      notifications.push({ kind: "firing", id: c.id, message: c.message });
      state[c.id] = { since: before?.since ?? now, lastSentAt: now, message: c.message };
    } else {
      state[c.id] = { ...before, message: c.message };
    }
  }
  for (const [id, before] of Object.entries(previous)) {
    if (!state[id]) {
      notifications.push({ kind: "resolved", id, message: `Resolved after ${duration(now - before.since)}: ${before.message}` });
    }
  }
  return { notifications, state };
}

export function duration(ms: number): string {
  const m = Math.round(ms / MINUTE);
  if (m < 1) return "under a minute";
  if (m < 90) return `${m} min`;
  const h = ms / (60 * MINUTE);
  return h < 48 ? `${Math.round(h * 10) / 10} h` : `${Math.round(h / 24)} days`;
}
