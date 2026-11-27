import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fieldMap } from "@salesforce-middleware/core";
import { salesforce } from "@salesforce-middleware/destinations";
import { D1Store, registerExpectations } from "../src/index.js";
import { mw } from "./fixture.js";

// Each test uses its own record, so a courier alarm left over from one test can't act in the next.
let n = 0;
let REC = "";
let KEY = "";
const store = () => new D1Store(env.DB);
const stub = (key: string = KEY) => env.COURIER.get(env.COURIER.idFromName(key));

/** Runs the record's alarm if one is set, then waits until its courier is idle. */
async function settle(key: string = KEY) {
  await runDurableObjectAlarm(stub(key));
  await (stub(key) as unknown as { idle(): Promise<void> }).idle();
}

let calls: { url: string; headers: Record<string, string>; body: string }[] = [];
/** Scripted answers, as plain data: a Response made here couldn't be read inside a Durable Object. */
let answers: { status: number; body?: string }[] = [];

// The local D1 database is shared by all tests in this file, so each test starts with empty tables.
beforeEach(async () => {
  await env.DB.batch(["messages", "attempts", "dead_letters", "record_state", "settings"]
    .map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  REC = `a${++n}`;
  KEY = `salesforce:Donation__c:${REC}`;
  calls = [];
  answers = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    calls.push({ url: String(input), headers, body: String(init?.body ?? "") });
    const a = answers.shift() ?? { status: 200, body: "{}" };
    return new Response(a.body ?? "", { status: a.status });
  });
});
// Let this test's courier finish before the next test, so its alarm can't run during it.
afterEach(async () => {
  await settle();
  vi.restoreAllMocks();
});

const worker = (exports as unknown as { default: Fetcher }).default;

function post(messages: unknown[], token = "tok-123") {
  return worker.fetch(new Request("https://mw.example/messages/salesforce", {
    method: "POST", headers: { "x-source-token": token, "content-type": "application/json" },
    body: JSON.stringify({ messages }),
  }));
}
const donation = (version: string, amount: number) => ({ type: "Donation__c", key: REC, version, payload: { Amount__c: amount } });
const status = async (version: string) => (await store().getMessage(`${KEY}:${version}`))?.status;

describe("the Worker on Cloudflare", () => {
  it("refuses a wrong token and stores nothing", async () => {
    const res = await post([donation("1", 50)], "nope");
    expect(res.status).toBe(401);
    expect(await store().getMessage(`${KEY}:1`)).toBeNull();
  });

  it("stores, answers 202, and the courier's alarm delivers with the idempotency key", async () => {
    const res = await post([donation("1", 50)]);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ accepted: 1, duplicates: 0 });
    await settle();
    expect(await status("1")).toBe("delivered");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: `https://receipts.example/receipts/${REC}`, body: '{"amount":50}' });
    expect(calls[0]!.headers["idempotency-key"]).toBe(`${KEY}:1`);
  });

  it("drops a duplicate on arrival", async () => {
    await post([donation("1", 50)]);
    const again = await post([donation("1", 50)]);
    expect(await again.json()).toEqual({ accepted: 0, duplicates: 1 });
  });

  it("retries a busy destination on the Durable Object's alarm", async () => {
    answers = [{ status: 503, body: "busy" }];
    const start = Date.now();
    await post([donation("1", 50)]);
    await settle();
    expect(await status("1")).toBe("retrying");
    const alarm = await runInDurableObject(stub(), (_o, state) => state.storage.getAlarm());
    expect(alarm).toBeGreaterThanOrEqual(start + 24_000);
    expect(alarm).toBeLessThanOrEqual(Date.now() + 36_000);

    vi.spyOn(Date, "now").mockReturnValue(alarm! + 1);
    await settle();
    expect(await status("1")).toBe("delivered");
    expect(calls.map((c) => c.headers["idempotency-key"])).toEqual([`${KEY}:1`, `${KEY}:1`]);
  });

  it("keeps order across requests: an older version arriving later is skipped", async () => {
    await post([donation("2026-11-26T10:00:05Z", 80)]);
    await settle();
    await post([donation("2026-11-26T10:00:01Z", 50)]);
    await settle();
    expect(await status("2026-11-26T10:00:01Z")).toBe("skipped_stale");
    expect(calls.map((c) => c.body)).toEqual(['{"amount":80}']);
  });

  it("the sweep wakes a record whose poke was lost", async () => {
    const now = Date.now();
    await store().insertMessages([{
      id: `${KEY}:1`, source: "salesforce", type: "Donation__c", key: REC, version: "1", payload: { Amount__c: 5 },
      status: "pending", receivedAt: now - 120_000, attempts: 0, nextAttemptAt: null,
    }]);
    expect(await runInDurableObject(stub(), (_o, state) => state.storage.getAlarm())).toBeNull(); // nobody poked it
    await mw.maintain(env as never, now);
    await settle();
    expect(await status("1")).toBe("delivered");
  });

  it("answers 404 elsewhere and 405 for GET on messages", async () => {
    expect((await worker.fetch(new Request("https://mw.example/"))).status).toBe(404);
    expect((await worker.fetch(new Request("https://mw.example/messages/salesforce"))).status).toBe(405);
  });
});

function admin(path: string, body?: Record<string, unknown>, token = "admin-secret") {
  return worker.fetch(new Request(`https://mw.example/admin${path}`, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }));
}

describe("the admin API", () => {
  it("needs the admin token", async () => {
    expect((await admin("/health", undefined, "wrong")).status).toBe(401);
    expect((await admin("/health")).status).toBe(200);
  });

  it("lists a dead letter, shows it without its payload, and replays it after a fix", async () => {
    answers = [{ status: 422, body: '{"error":"amount must be positive"}' }];
    await post([donation("1", -5)]);
    await settle();
    expect(await status("1")).toBe("dead");

    const list = await (await admin("/dead-letters")).json() as { deadLetters: { messageId: string; reason: string }[] };
    expect(list.deadLetters.map((d) => d.messageId)).toContain(`${KEY}:1`);
    const shown = await (await admin(`/messages/${encodeURIComponent(`${KEY}:1`)}`)).json() as Record<string, any>;
    expect(shown.message.hasPayload).toBe(true);
    expect(shown.message.payload).toBeUndefined();
    expect(shown.attempts).toHaveLength(1);
    expect(shown.deadLetter.reason).toContain("amount must be positive");

    expect((await admin(`/dead-letters/${encodeURIComponent(`${KEY}:1`)}/replay`, { note: "fixed upstream" })).status).toBe(400); // no "by"
    const replayed = await admin(`/dead-letters/${encodeURIComponent(`${KEY}:1`)}/replay`, { by: "Fasil", note: "fixed upstream" });
    expect(replayed.status).toBe(200);
    await settle();
    expect(await status("1")).toBe("delivered");
    expect((await admin(`/dead-letters/${encodeURIComponent(`${KEY}:1`)}/replay`, { by: "Fasil" })).status).toBe(409); // already done
  });

  it("pauses and resumes delivery", async () => {
    expect((await admin("/pause", { by: "Fasil" })).status).toBe(400); // a reason is required
    expect((await admin("/pause", { by: "Fasil", reason: "data load" })).status).toBe(200);
    await post([donation("1", 50)]);
    await settle();
    expect(await status("1")).toBe("pending");
    const health = await (await admin("/health")).json() as { controls: { paused: Record<string, unknown> } };
    expect(Object.keys(health.controls.paused)).toEqual(["*"]);
    expect((await admin("/resume", { by: "Fasil" })).status).toBe(200);
    await settle();
    expect(await status("1")).toBe("delivered");
  });

  it("suppresses a source for a window", async () => {
    const until = new Date(Date.now() + 3_600_000).toISOString();
    expect((await admin("/suppress", { by: "Fasil", reason: "migration", source: "salesforce", until })).status).toBe(200);
    await post([donation("1", 50)]);
    await settle();
    expect(await status("1")).toBe("suppressed");
    expect(calls).toHaveLength(0);
    expect((await admin("/unsuppress", { by: "Fasil", source: "salesforce" })).status).toBe(200);
  });

  it("runs each destination's check", async () => {
    const r = await admin("/check");
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, results: [{ destination: "receipts.example", routes: ["receipts"] }] });
  });
});

describe("alerts and daily checks", () => {
  const MIN = 60_000;
  const hook = () => calls.filter((c) => c.url === "https://hooks.example/alert").map((c) => JSON.parse(c.body).text as string);
  const delivered = (receivedAt: number, version: string) => store().insertMessages([{
    id: `${KEY}:${version}`, source: "salesforce", type: "Donation__c", key: REC, version,
    status: "delivered", receivedAt, attempts: 1, nextAttemptAt: null,
  }]);

  it("alerts on silence once, not again within the hour, and says when it's resolved", async () => {
    const now = Date.now();
    await delivered(now - 120 * MIN, "1");
    await mw.maintain(env as never, now);
    expect(hook()).toEqual(["ALERT [salesforce-middleware] No messages from salesforce for 2 h (it usually sends every 5 min)."]);

    await mw.maintain(env as never, now + 5 * MIN);
    expect(hook()).toHaveLength(1);

    await delivered(now + 6 * MIN, "2");
    await mw.maintain(env as never, now + 7 * MIN);
    expect(hook()[1]).toMatch(/^RESOLVED \[salesforce-middleware\] Resolved after 7 min: No messages from salesforce/);
  });

  it("sends an alert again next time if the webhook failed", async () => {
    const now = Date.now();
    await delivered(now - 120 * MIN, "1");
    answers = [{ status: 500 }];
    await mw.maintain(env as never, now);
    await mw.maintain(env as never, now + MIN);
    expect(hook()).toHaveLength(2);
    expect(hook()[0]).toBe(hook()[1]);
  });

  it("the daily check alerts when a destination's health path fails", async () => {
    answers = [{ status: 503, body: "down" }];
    const results = await mw.runChecks(env as never, Date.now());
    expect(results).toMatchObject([{ destination: "receipts.example", ok: false }]);
    expect(hook()).toEqual(["ALERT [salesforce-middleware] Daily check failed (routes receipts): receipts.example: /health answered 503"]);
  });
});

describe("routes and checks", () => {
  it("a Salesforce field-map route registers the fields it writes for the check", () => {
    const sf = salesforce({ loginUrl: "https://login.salesforce.com", clientId: "c", username: "u", privateKey: "x", orgId: "00D000000000001" });
    registerExpectations([{
      name: "signups", source: "webapp", type: "signup", destination: sf,
      handler: fieldMap({ object: "Contact", externalId: "App_Id__c", fields: { LastName: "last", Email: "email" } }),
    }]);
    expect((sf as unknown as { cfg: { expect: unknown } }).cfg.expect).toEqual({ Contact: { fields: ["LastName", "Email"], externalId: "App_Id__c" } });
  });
});
