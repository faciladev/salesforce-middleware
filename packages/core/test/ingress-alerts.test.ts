import { describe, expect, it } from "vitest";
import { evaluate, receive, sign, transitions, type Stats } from "../src/index.js";
import { SECRET, setup } from "./harness.js";

describe("receiving", () => {
  it("refuses unsigned, unknown, malformed and unrouted batches, storing nothing", async () => {
    const t = setup();
    const deps = { ...t.deps, auth: (s: string) => (s === "salesforce" ? { hmac: SECRET } : undefined) };
    const body = JSON.stringify({ messages: [{ type: "Contact", key: "1", version: "1" }] });
    expect(await receive("salesforce", body, { signature: null }, deps)).toMatchObject({ ok: false, status: 401 });
    expect(await receive("nobody", body, { signature: await sign(SECRET, body, t.clock.now()) }, deps)).toMatchObject({ ok: false, status: 401 });

    const bad = JSON.stringify({ messages: [{ type: "Contact", key: "a:b", version: "1" }] });
    expect(await receive("salesforce", bad, { signature: await sign(SECRET, bad, t.clock.now()) }, deps)).toMatchObject({ ok: false, status: 400 });

    const unrouted = JSON.stringify({ messages: [{ type: "Contact", key: "1", version: "1" }, { type: "Lead", key: "2", version: "1" }] });
    expect(await receive("salesforce", unrouted, { signature: await sign(SECRET, unrouted, t.clock.now()) }, deps))
      .toMatchObject({ ok: false, status: 422, error: expect.stringContaining("Lead") });
    expect(t.store.messages.size).toBe(0);
  });

  it("accepts a token source with the right token only", async () => {
    const t = setup();
    const deps = { ...t.deps, auth: () => ({ token: "abc123" }) };
    const body = JSON.stringify({ messages: [{ type: "Contact", key: "1", version: "1" }] });
    expect(await receive("salesforce", body, { token: "abc124" }, deps)).toMatchObject({ ok: false, status: 401 });
    expect(await receive("salesforce", body, {}, deps)).toMatchObject({ ok: false, status: 401 });
    expect(await receive("salesforce", body, { token: "abc123" }, deps)).toMatchObject({ ok: true, accepted: 1 });
  });
});

describe("the safety sweep's queries", () => {
  it("finds records whose courier should have run", async () => {
    const t = setup();
    await t.send([{ type: "Contact", key: "A", version: "1" }, { type: "Contact", key: "B", version: "1" }]);
    expect(await t.store.dueKeys(t.clock.now(), 60_000, 10)).toEqual([]);
    t.clock.advance(61_000);
    expect((await t.store.dueKeys(t.clock.now(), 60_000, 10)).sort()).toEqual(["salesforce:Contact:A", "salesforce:Contact:B"]);
    await t.run("salesforce:Contact:A");
    expect(await t.store.dueKeys(t.clock.now(), 60_000, 10)).toEqual(["salesforce:Contact:B"]);
    expect(await t.store.openKeys(10)).toEqual(["salesforce:Contact:B"]);
  });
});

const stats = (over: Partial<Stats> = {}): Stats => ({
  lastReceived: {}, oldestOpenAt: null, openCount: 0, openDeadLetters: 0, attemptsLastHour: { total: 0, failed: 0 }, ...over,
});
const MIN = 60_000;

describe("alerts", () => {
  const cfg = { expectedEvery: { salesforce: 5 * MIN } };

  it("fires on silence, lag, dead letters and failure rate", () => {
    const now = 1_000 * MIN;
    const c = evaluate(stats({
      lastReceived: { salesforce: now - 120 * MIN }, oldestOpenAt: now - 20 * MIN, openCount: 3,
      openDeadLetters: 2, attemptsLastHour: { total: 40, failed: 12 },
    }), now, cfg);
    expect(c.map((x) => x.rule)).toEqual(["silence", "lag", "dead_letters", "failure_rate"]);
    expect(c[0]!.message).toBe("No messages from salesforce for 2 h (it usually sends every 5 min).");
  });

  it("stays quiet when things are normal, and with too few attempts to judge a rate", () => {
    const now = 1_000 * MIN;
    expect(evaluate(stats({ lastReceived: { salesforce: now - 6 * MIN }, attemptsLastHour: { total: 5, failed: 5 } }), now, cfg)).toEqual([]);
  });

  it("sends once, repeats hourly while firing, and says when it's resolved", () => {
    const cond = [{ id: "lag", rule: "lag" as const, message: "slow" }];
    const a = transitions(cond, {}, 0, {});
    expect(a.notifications).toEqual([{ kind: "firing", id: "lag", message: "slow" }]);
    const b = transitions(cond, a.state, 5 * MIN, {});
    expect(b.notifications).toEqual([]);
    const c = transitions(cond, b.state, 61 * MIN, {});
    expect(c.notifications).toHaveLength(1);
    const d = transitions([], c.state, 70 * MIN, {});
    expect(d.notifications).toEqual([{ kind: "resolved", id: "lag", message: "Resolved after 70 min: slow" }]);
  });
});
