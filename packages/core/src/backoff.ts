/**
 * How long to wait before the next try. Each wait is longer than the last, so a struggling
 * destination isn't buried under retries, with some randomness so that many messages that
 * failed together don't all come back at the same moment.
 */
import type { Random } from "./ports.js";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** The wait after failed attempt 1, 2, 3, …; the last repeats. */
export const SCHEDULE_MS = [30 * SECOND, 2 * MINUTE, 8 * MINUTE, 30 * MINUTE, 2 * HOUR];
export const MAX_RETRY_AFTER_MS = 24 * HOUR;
const JITTER = 0.2;

/**
 * The wait after a failed attempt. `attempt` counts from 1. A Retry-After from the destination
 * is used instead when it asks for longer, up to a day.
 */
export function retryDelay(attempt: number, random: Random, retryAfterMs?: number): number {
  const base = SCHEDULE_MS[Math.min(Math.max(attempt, 1), SCHEDULE_MS.length) - 1]!;
  const jittered = Math.round(base * (1 - JITTER + 2 * JITTER * random()));
  if (retryAfterMs !== undefined && retryAfterMs > jittered) {
    return Math.min(retryAfterMs, MAX_RETRY_AFTER_MS);
  }
  return jittered;
}
