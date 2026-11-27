/**
 * A Store kept in memory. For tests and for trying the middleware locally; it forgets
 * everything when the process ends, so it's not for real messages.
 */
import { courierKey, OPEN_STATUSES, type Message } from "./message.js";
import { byVersionThenArrival } from "./ordering.js";
import type { Attempt, Controls, DeadLetter, Stats, Store } from "./ports.js";

const HOUR = 3_600_000;
const clone = <T>(v: T): T => structuredClone(v);

export class MemoryStore implements Store {
  messages = new Map<string, Message>();
  versions = new Map<string, string>();
  receipts = new Map<string, Record<string, unknown>>();
  holds = new Map<string, string>();
  attemptLog: Attempt[] = [];
  dead = new Map<string, DeadLetter>();
  controls: Controls = { paused: {}, suppressed: {} };

  async insertMessages(messages: Message[]): Promise<string[]> {
    const added: string[] = [];
    for (const m of messages) {
      if (this.messages.has(m.id)) continue;
      this.messages.set(m.id, clone(m));
      added.push(m.id);
    }
    return added;
  }

  async getMessage(id: string) {
    const m = this.messages.get(id);
    return m ? clone(m) : null;
  }

  async openMessages(key: string) {
    return [...this.messages.values()]
      .filter((m) => courierKey(m.source, m.type, m.key) === key && OPEN_STATUSES.includes(m.status))
      .sort(byVersionThenArrival)
      .map(clone);
  }

  async updateMessage(id: string, change: Partial<Pick<Message, "status" | "attempts" | "nextAttemptAt">>) {
    const m = this.messages.get(id);
    if (!m) throw new Error(`no message ${id}`);
    Object.assign(m, change);
  }

  async purgePayloads(before: number) {
    let n = 0;
    for (const m of this.messages.values()) {
      const deadOpen = this.dead.get(m.id)?.resolved === null;
      if (m.receivedAt < before && !OPEN_STATUSES.includes(m.status) && !deadOpen && m.payload !== undefined) {
        delete m.payload;
        n++;
      }
    }
    return n;
  }

  async lastVersion(key: string) { return this.versions.get(key) ?? null; }
  async setLastVersion(key: string, version: string) { this.versions.set(key, version); }
  async getReceipt(key: string) { const r = this.receipts.get(key); return r ? clone(r) : null; }
  async setReceipt(key: string, fields: Record<string, unknown>) { this.receipts.set(key, clone(fields)); }
  async getHold(key: string) { return this.holds.get(key) ?? null; }
  async setHold(key: string, messageId: string | null) {
    if (messageId === null) this.holds.delete(key); else this.holds.set(key, messageId);
  }

  async recordAttempt(a: Attempt) { this.attemptLog.push(clone(a)); }
  async attempts(messageId: string) { return this.attemptLog.filter((a) => a.messageId === messageId).map(clone); }

  async addDeadLetter(d: DeadLetter) { this.dead.set(d.messageId, clone(d)); }
  async getDeadLetter(id: string) { const d = this.dead.get(id); return d ? clone(d) : null; }
  async deadLetters(filter: { route?: string; open?: boolean } = {}) {
    return [...this.dead.values()]
      .filter((d) => (filter.route === undefined || d.route === filter.route)
        && (filter.open === undefined || (d.resolved === null) === filter.open))
      .sort((a, b) => a.at - b.at)
      .map(clone);
  }
  async resolveDeadLetter(id: string, resolved: NonNullable<DeadLetter["resolved"]>) {
    const d = this.dead.get(id);
    if (!d) throw new Error(`no dead letter ${id}`);
    d.resolved = clone(resolved);
  }

  async getControls() { return clone(this.controls); }
  async setControls(c: Controls) { this.controls = clone(c); }

  settings = new Map<string, unknown>();
  async getSetting<T>(name: string) { return (this.settings.has(name) ? clone(this.settings.get(name)) : null) as T | null; }
  async setSetting(name: string, value: unknown) { this.settings.set(name, clone(value)); }

  async dueKeys(now: number, graceMs: number, limit: number) {
    const keys = new Set<string>();
    for (const m of this.messages.values()) {
      const due = (m.status === "pending" && m.receivedAt < now - graceMs)
        || (m.status === "retrying" && m.nextAttemptAt !== null && m.nextAttemptAt < now - graceMs);
      if (due) keys.add(courierKey(m.source, m.type, m.key));
    }
    return [...keys].slice(0, limit);
  }

  async openKeys(limit: number) {
    const keys = new Set<string>();
    for (const m of this.messages.values()) {
      if (OPEN_STATUSES.includes(m.status)) keys.add(courierKey(m.source, m.type, m.key));
    }
    return [...keys].slice(0, limit);
  }

  async stats(now: number): Promise<Stats> {
    const lastReceived: Record<string, number> = {};
    let oldestOpenAt: number | null = null;
    let openCount = 0;
    for (const m of this.messages.values()) {
      lastReceived[m.source] = Math.max(lastReceived[m.source] ?? 0, m.receivedAt);
      if (OPEN_STATUSES.includes(m.status)) {
        openCount++;
        oldestOpenAt = oldestOpenAt === null ? m.receivedAt : Math.min(oldestOpenAt, m.receivedAt);
      }
    }
    const recent = this.attemptLog.filter((a) => a.at > now - HOUR && a.at <= now);
    return {
      lastReceived, oldestOpenAt, openCount,
      openDeadLetters: [...this.dead.values()].filter((d) => d.resolved === null).length,
      attemptsLastHour: { total: recent.length, failed: recent.filter((a) => a.outcome !== "success").length },
    };
  }
}
