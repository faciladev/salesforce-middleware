/**
 * The situations from the courier explainer, end to end through the core.
 */
import { describe, expect, it } from "vitest";
import { fieldMap, pause, replay, resume, suppress } from "../src/index.js";
import { ok200, setup, status } from "./harness.js";

const KEY = "salesforce:Contact:003A";
const v = (s: number) => `2026-11-26T10:00:${String(s).padStart(2, "0")}.000+0000`;
const phone = (version: string, Phone: string) => ({ type: "Contact", key: "003A", version, payload: { Phone } });
const idOf = (version: string) => `salesforce:Contact:003A:${version}`;

describe("a normal delivery", () => {
  it("stores, then delivers once with the message id as the idempotency key, and logs it", async () => {
    const t = setup();
    const r = await t.send([phone(v(1), "555-0123")]);
    expect(r).toMatchObject({ ok: true, accepted: 1, courierKeys: [KEY] });
    expect(await t.statusOf(idOf(v(1)))).toBe("pending");

    expect(await t.run(KEY)).toEqual({ finished: 1, wakeAt: null });
    expect(t.dest.calls).toEqual([{ op: { method: "PUT", path: "/contacts/003A", body: { phone: "555-0123" } }, idempotencyKey: idOf(v(1)) }]);
    expect(await t.statusOf(idOf(v(1)))).toBe("delivered");
    const outcome = t.logs.find((l) => l.event === "outcome")!;
    expect(outcome).toMatchObject({ outcome: "delivered", attempt: 1, status: 200 });
    expect(JSON.stringify(t.logs)).not.toContain("555-0123"); // values never logged
  });
});

describe("the destination is busy", () => {
  it("retries temporary failures with growing waits, then delivers", async () => {
    const t = setup({ script: [status(503), status(503)] });
    await t.send([phone(v(1), "555-0123")]);

    const first = await t.run(KEY);
    expect(first.wakeAt).toBe(t.clock.now() + 30_000);
    expect(await t.statusOf(idOf(v(1)))).toBe("retrying");
    expect(await t.run(KEY)).toEqual({ finished: 0, wakeAt: first.wakeAt }); // not due yet: nothing sent
    expect(t.dest.calls).toHaveLength(1);

    t.clock.advance(30_000);
    const second = await t.run(KEY);
    expect(second.wakeAt).toBe(t.clock.now() + 120_000);

    t.clock.advance(120_000);
    expect(await t.run(KEY)).toEqual({ finished: 1, wakeAt: null });
    expect(await t.statusOf(idOf(v(1)))).toBe("delivered");
    expect(t.dest.calls.map((c) => c.idempotencyKey)).toEqual([idOf(v(1)), idOf(v(1)), idOf(v(1))]);
    expect((await t.store.attempts(idOf(v(1)))).map((a) => a.outcome)).toEqual(["temporary", "temporary", "success"]);
  });

  it("gives up after maxAttempts and makes a dead letter", async () => {
    const t = setup({
      script: Array(3).fill(status(503)),
      routes: (dest) => [{ name: "contacts", source: "salesforce", type: "Contact", destination: dest, maxAttempts: 3,
        handler: fieldMap({ method: "PUT", path: "/c/{key}", fields: {} }) }],
    });
    await t.send([phone(v(1), "x")]);
    for (let i = 0; i < 3; i++) { const r = await t.run(KEY); if (r.wakeAt) t.clock.t = r.wakeAt; }
    expect(await t.statusOf(idOf(v(1)))).toBe("dead");
    expect((await t.store.getDeadLetter(idOf(v(1))))!.reason).toMatch(/gave up after 3 attempts/);
  });
});

describe("sent twice", () => {
  it("a lost reply leads to a retry with the same key, and the destination makes one record", async () => {
    let calls = 0;
    const t = setup({ script: [() => { calls++; return { kind: "timeout", error: "no reply" }; }] });
    await t.send([{ type: "Contact", key: "003A", version: v(1), payload: { Phone: "x" } }]);
    // The destination did act on the first request; only the reply was lost.
    t.dest.seen.set(idOf(v(1)), ok200()); t.dest.created.push(idOf(v(1)));

    const r = await t.run(KEY);
    t.clock.t = r.wakeAt!;
    await t.run(KEY);
    expect(calls).toBe(1);
    expect(t.dest.calls.map((c) => c.idempotencyKey)).toEqual([idOf(v(1)), idOf(v(1))]);
    expect(t.dest.created).toEqual([idOf(v(1))]); // one record
  });

  it("the same change received twice is stored once", async () => {
    const t = setup();
    expect(await t.send([phone(v(1), "x"), phone(v(1), "x")])).toMatchObject({ accepted: 1, duplicates: 1 });
    expect(await t.send([phone(v(1), "x")])).toMatchObject({ accepted: 0, duplicates: 1, courierKeys: [] });
  });
});

describe("wrong order", () => {
  it("an older version arriving later is skipped", async () => {
    const t = setup();
    await t.send([phone(v(5), "555-0199")]);
    await t.run(KEY);
    await t.send([phone(v(1), "555-0101")]);
    await t.run(KEY);
    expect(await t.statusOf(idOf(v(1)))).toBe("skipped_stale");
    expect(t.dest.calls.map((c) => (c.op.body as { phone: string }).phone)).toEqual(["555-0199"]);
  });

  it("messages waiting together are delivered oldest version first", async () => {
    const t = setup();
    await t.send([phone(v(5), "new"), phone(v(1), "old")]);
    await t.run(KEY);
    expect(t.dest.calls.map((c) => (c.op.body as { phone: string }).phone)).toEqual(["old", "new"]);
  });

  it("a later message waits while an earlier one is retrying", async () => {
    const t = setup({ script: [status(503)] });
    await t.send([phone(v(1), "first"), phone(v(2), "second")]);
    const r = await t.run(KEY);
    expect(await t.statusOf(idOf(v(2)))).toBe("pending");
    t.clock.t = r.wakeAt!;
    await t.run(KEY);
    expect(t.dest.calls.map((c) => (c.op.body as { phone: string }).phone)).toEqual(["first", "first", "second"]);
  });
});

describe("a broken message", () => {
  it("goes to the dead letters at once, and a replay after the fix delivers it", async () => {
    const t = setup({ script: [status(400, '[{"errorCode":"REQUIRED_FIELD_MISSING","message":"LastName"}]')] });
    await t.send([phone(v(1), "x")]);
    await t.run(KEY);
    expect(await t.statusOf(idOf(v(1)))).toBe("dead");
    expect(t.dest.calls).toHaveLength(1); // no retries
    expect((await t.store.deadLetters({ open: true }))[0]).toMatchObject({ messageId: idOf(v(1)), reason: expect.stringContaining("REQUIRED_FIELD_MISSING") });

    const key = await replay(t.store, t.clock, t.deps.log, idOf(v(1)), { by: "Fasil", note: "mapped LastName" });
    await t.run(key);
    expect(await t.statusOf(idOf(v(1)))).toBe("delivered");
    expect(await t.store.deadLetters({ open: true })).toEqual([]);
    expect((await t.store.getDeadLetter(idOf(v(1))))!.resolved).toMatchObject({ action: "replayed", by: "Fasil" });
  });

  it("a handler that can't build the request makes a dead letter without sending anything", async () => {
    const t = setup({ routes: (dest) => [{ name: "contacts", source: "salesforce", type: "Contact", destination: dest,
      handler: fieldMap({ method: "POST", path: "/c", fields: { last: "LastName" }, required: ["last"] }) }] });
    await t.send([phone(v(1), "x")]);
    await t.run(KEY);
    expect(t.dest.calls).toHaveLength(0);
    expect((await t.store.getDeadLetter(idOf(v(1))))!.reason).toMatch(/"last" is required/);
  });

  it("with onDead: hold, the record's later messages wait until the dead letter is dealt with", async () => {
    const t = setup({
      script: [status(400)],
      routes: (dest) => [{ name: "contacts", source: "salesforce", type: "Contact", destination: dest, onDead: "hold",
        handler: fieldMap({ method: "PUT", path: "/c/{key}", fields: { phone: "Phone" } }) }],
    });
    await t.send([phone(v(1), "a"), phone(v(2), "b")]);
    expect(await t.run(KEY)).toMatchObject({ blocked: "held" });
    expect(await t.statusOf(idOf(v(2)))).toBe("pending");
    await replay(t.store, t.clock, t.deps.log, idOf(v(1)), { by: "Fasil", note: "fixed" });
    await t.run(KEY);
    expect(await t.statusOf(idOf(v(1)))).toBe("delivered");
    expect(await t.statusOf(idOf(v(2)))).toBe("delivered");
  });
});

describe("echoes", () => {
  it("a change that only reports back what the middleware wrote is skipped", async () => {
    const t = setup({
      routes: (dest) => [
        { name: "to-salesforce", source: "webapp", type: "signup", destination: dest,
          handler: fieldMap({ object: "Contact", externalId: "App_Id__c", fields: { LastName: "last" }, receiptFor: { source: "salesforce" } }) },
        { name: "from-salesforce", source: "salesforce", type: "Contact", destination: dest,
          handler: fieldMap({ method: "PUT", path: "/users/{key}", fields: { last: "LastName" } }) },
      ],
    });
    await t.send([{ type: "signup", key: "u-9", version: "1", payload: { last: "Okafor" } }], "webapp");
    await t.run("webapp:signup:u-9");
    // Salesforce reports the change the middleware just made...
    await t.send([{ type: "Contact", key: "u-9", version: v(3), payload: { LastName: "Okafor" } }]);
    await t.run("salesforce:Contact:u-9");
    expect(await t.statusOf(`salesforce:Contact:u-9:${v(3)}`)).toBe("skipped_echo");
    // ...but a real edit in Salesforce goes through.
    await t.send([{ type: "Contact", key: "u-9", version: v(9), payload: { LastName: "Okafor-Bell" } }]);
    await t.run("salesforce:Contact:u-9");
    expect(await t.statusOf(`salesforce:Contact:u-9:${v(9)}`)).toBe("delivered");
    expect(t.dest.calls.map((c) => c.op.path)).toEqual(["/sobjects/Contact/App_Id__c/u-9", "/users/u-9"]);
  });
});

describe("pause and suppress", () => {
  it("paused messages are kept, then delivered in order after resume", async () => {
    const t = setup();
    await pause(t.store, t.clock, t.deps.log, "*", { by: "Fasil", reason: "data load" });
    await t.send([phone(v(2), "b"), phone(v(1), "a")]);
    expect(await t.run(KEY)).toMatchObject({ blocked: "paused", finished: 0 });
    expect(t.dest.calls).toHaveLength(0);
    await resume(t.store, t.clock, t.deps.log, "*", "Fasil");
    await t.run(KEY);
    expect(t.dest.calls.map((c) => (c.op.body as { phone: string }).phone)).toEqual(["a", "b"]);
  });

  it("messages that arrive during a suppress window are recorded, never delivered", async () => {
    const t = setup();
    await suppress(t.store, t.clock, t.deps.log, "salesforce", t.clock.now() + 3_600_000, { by: "Fasil", reason: "migration" });
    await t.send([phone(v(1), "a")]);
    await t.run(KEY);
    expect(await t.statusOf(idOf(v(1)))).toBe("suppressed");
    t.clock.advance(3_600_001);
    await t.send([phone(v(2), "b")]);
    await t.run(KEY);
    expect(await t.statusOf(idOf(v(2)))).toBe("delivered");
  });
});
