import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { D1Store } from "../src/index.js";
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
let answers: Response[] = [];

beforeEach(() => {
  REC = `a${++n}`;
  KEY = `salesforce:Donation__c:${REC}`;
  calls = [];
  answers = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    calls.push({ url: String(input), headers, body: String(init?.body ?? "") });
    return answers.shift() ?? new Response("{}", { status: 200 });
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
    answers = [new Response("busy", { status: 503 })];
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
