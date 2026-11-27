/**
 * The Store on Cloudflare D1 (SQLite). Schema in migrations/0001_init.sql.
 *
 * Ordering by version is decided by the core (`byVersionThenArrival`), not by SQL, so a record's
 * open messages are read and then sorted here. A record rarely has more than a few open.
 */
import {
  byVersionThenArrival, courierKey, OPEN_STATUSES,
  type Attempt, type Controls, type DeadLetter, type Message, type Stats, type Store,
} from "@salesforce-middleware/core";

const HOUR = 3_600_000;
const OPEN = `('${OPEN_STATUSES.join("','")}')`;

interface MessageRow {
  id: string; source: string; type: string; key: string; version: string; payload: string | null;
  status: Message["status"]; received_at: number; attempts: number; next_attempt_at: number | null;
}
interface DeadRow { message_id: string; route: string; courier_key: string; reason: string; at: number; resolved: string | null }

const toMessage = (r: MessageRow): Message => ({
  id: r.id, source: r.source, type: r.type, key: r.key, version: r.version,
  ...(r.payload === null ? {} : { payload: JSON.parse(r.payload) as unknown }),
  status: r.status, receivedAt: r.received_at, attempts: r.attempts, nextAttemptAt: r.next_attempt_at,
});
const toDead = (r: DeadRow): DeadLetter => ({
  messageId: r.message_id, route: r.route, courierKey: r.courier_key, reason: r.reason, at: r.at,
  resolved: r.resolved === null ? null : (JSON.parse(r.resolved) as DeadLetter["resolved"]),
});

export class D1Store implements Store {
  constructor(private readonly db: D1Database) {}

  async insertMessages(messages: Message[]): Promise<string[]> {
    if (!messages.length) return [];
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO messages (id, source, type, key, courier_key, version, payload, status, received_at, attempts, next_attempt_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const results = await this.db.batch(messages.map((m) => stmt.bind(
      m.id, m.source, m.type, m.key, courierKey(m.source, m.type, m.key), m.version,
      m.payload === undefined ? null : JSON.stringify(m.payload), m.status, m.receivedAt, m.attempts, m.nextAttemptAt,
    )));
    return messages.filter((_, i) => (results[i]?.meta.changes ?? 0) > 0).map((m) => m.id);
  }

  async getMessage(id: string) {
    const r = await this.db.prepare("SELECT * FROM messages WHERE id = ?").bind(id).first<MessageRow>();
    return r ? toMessage(r) : null;
  }

  async openMessages(key: string) {
    const { results } = await this.db
      .prepare(`SELECT * FROM messages WHERE courier_key = ? AND status IN ${OPEN}`).bind(key).all<MessageRow>();
    return results.map(toMessage).sort(byVersionThenArrival);
  }

  async updateMessage(id: string, change: Partial<Pick<Message, "status" | "attempts" | "nextAttemptAt">>) {
    const sets: string[] = [];
    const values: unknown[] = [];
    if (change.status !== undefined) { sets.push("status = ?"); values.push(change.status); }
    if (change.attempts !== undefined) { sets.push("attempts = ?"); values.push(change.attempts); }
    if (change.nextAttemptAt !== undefined) { sets.push("next_attempt_at = ?"); values.push(change.nextAttemptAt); }
    if (!sets.length) return;
    await this.db.prepare(`UPDATE messages SET ${sets.join(", ")} WHERE id = ?`).bind(...values, id).run();
  }

  async purgePayloads(before: number) {
    const r = await this.db.prepare(
      `UPDATE messages SET payload = NULL
       WHERE payload IS NOT NULL AND received_at < ? AND status NOT IN ${OPEN}
         AND id NOT IN (SELECT message_id FROM dead_letters WHERE resolved IS NULL)`,
    ).bind(before).run();
    return r.meta.changes;
  }

  private async state(key: string) {
    return this.db.prepare("SELECT last_version, receipt, hold FROM record_state WHERE courier_key = ?").bind(key)
      .first<{ last_version: string | null; receipt: string | null; hold: string | null }>();
  }
  private async setState(key: string, column: "last_version" | "receipt" | "hold", value: string | null) {
    await this.db.prepare(
      `INSERT INTO record_state (courier_key, ${column}) VALUES (?, ?)
       ON CONFLICT (courier_key) DO UPDATE SET ${column} = excluded.${column}`,
    ).bind(key, value).run();
  }

  async lastVersion(key: string) { return (await this.state(key))?.last_version ?? null; }
  async setLastVersion(key: string, version: string) { await this.setState(key, "last_version", version); }
  async getReceipt(key: string) {
    const r = (await this.state(key))?.receipt;
    return r ? (JSON.parse(r) as Record<string, unknown>) : null;
  }
  async setReceipt(key: string, fields: Record<string, unknown>) { await this.setState(key, "receipt", JSON.stringify(fields)); }
  async getHold(key: string) { return (await this.state(key))?.hold ?? null; }
  async setHold(key: string, messageId: string | null) { await this.setState(key, "hold", messageId); }

  async recordAttempt(a: Attempt) {
    await this.db.prepare(
      "INSERT INTO attempts (message_id, number, at, duration_ms, outcome, status, reason) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind(a.messageId, a.number, a.at, a.durationMs, a.outcome, a.status, a.reason).run();
  }
  async attempts(messageId: string) {
    const { results } = await this.db.prepare("SELECT * FROM attempts WHERE message_id = ? ORDER BY number, at").bind(messageId)
      .all<{ message_id: string; number: number; at: number; duration_ms: number; outcome: Attempt["outcome"]; status: number | null; reason: string }>();
    return results.map((r) => ({
      messageId: r.message_id, number: r.number, at: r.at, durationMs: r.duration_ms, outcome: r.outcome, status: r.status, reason: r.reason,
    }));
  }

  async addDeadLetter(d: DeadLetter) {
    await this.db.prepare(
      `INSERT INTO dead_letters (message_id, route, courier_key, reason, at, resolved) VALUES (?, ?, ?, ?, ?, NULL)
       ON CONFLICT (message_id) DO UPDATE SET route = excluded.route, reason = excluded.reason, at = excluded.at, resolved = NULL`,
    ).bind(d.messageId, d.route, d.courierKey, d.reason, d.at).run();
  }
  async getDeadLetter(id: string) {
    const r = await this.db.prepare("SELECT * FROM dead_letters WHERE message_id = ?").bind(id).first<DeadRow>();
    return r ? toDead(r) : null;
  }
  async deadLetters(filter: { route?: string; open?: boolean } = {}) {
    const where: string[] = [];
    const values: unknown[] = [];
    if (filter.route !== undefined) { where.push("route = ?"); values.push(filter.route); }
    if (filter.open !== undefined) where.push(filter.open ? "resolved IS NULL" : "resolved IS NOT NULL");
    const sql = `SELECT * FROM dead_letters ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY at LIMIT 1000`;
    const { results } = await this.db.prepare(sql).bind(...values).all<DeadRow>();
    return results.map(toDead);
  }
  async resolveDeadLetter(id: string, resolved: NonNullable<DeadLetter["resolved"]>) {
    await this.db.prepare("UPDATE dead_letters SET resolved = ? WHERE message_id = ?").bind(JSON.stringify(resolved), id).run();
  }

  async getSetting<T>(name: string) {
    const r = await this.db.prepare("SELECT value FROM settings WHERE name = ?").bind(name).first<{ value: string }>();
    return r ? (JSON.parse(r.value) as T) : null;
  }
  async setSetting(name: string, value: unknown) {
    await this.db.prepare("INSERT INTO settings (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value")
      .bind(name, JSON.stringify(value)).run();
  }
  async getControls(): Promise<Controls> {
    return (await this.getSetting<Controls>("controls")) ?? { paused: {}, suppressed: {} };
  }
  async setControls(c: Controls) { await this.setSetting("controls", c); }

  async dueKeys(now: number, graceMs: number, limit: number) {
    const { results } = await this.db.prepare(
      `SELECT DISTINCT courier_key FROM messages
       WHERE (status = 'pending' AND received_at < ?) OR (status = 'retrying' AND next_attempt_at < ?)
       LIMIT ?`,
    ).bind(now - graceMs, now - graceMs, limit).all<{ courier_key: string }>();
    return results.map((r) => r.courier_key);
  }
  async openKeys(limit: number) {
    const { results } = await this.db.prepare(`SELECT DISTINCT courier_key FROM messages WHERE status IN ${OPEN} LIMIT ?`)
      .bind(limit).all<{ courier_key: string }>();
    return results.map((r) => r.courier_key);
  }

  async stats(now: number): Promise<Stats> {
    const [last, open, dead, attempts] = await this.db.batch<Record<string, number | string | null>>([
      this.db.prepare("SELECT source, MAX(received_at) AS last FROM messages GROUP BY source"),
      this.db.prepare(`SELECT COUNT(*) AS n, MIN(received_at) AS oldest FROM messages WHERE status IN ${OPEN}`),
      this.db.prepare("SELECT COUNT(*) AS n FROM dead_letters WHERE resolved IS NULL"),
      this.db.prepare("SELECT COUNT(*) AS total, SUM(outcome != 'success') AS failed FROM attempts WHERE at > ? AND at <= ?").bind(now - HOUR, now),
    ]);
    const openRow = open!.results[0]!;
    const attemptRow = attempts!.results[0]!;
    return {
      lastReceived: Object.fromEntries(last!.results.map((r) => [r.source as string, r.last as number])),
      oldestOpenAt: (openRow.oldest as number | null) ?? null,
      openCount: openRow.n as number,
      openDeadLetters: dead!.results[0]!.n as number,
      attemptsLastHour: { total: attemptRow.total as number, failed: (attemptRow.failed as number | null) ?? 0 },
    };
  }
}
