import { describe, expect, it } from "vitest";
import {
  checkStale, classify, compareVersions, fieldMap, PermanentHandlerError, retryDelay, SCHEDULE_MS,
  type Message,
} from "../src/index.js";
import { status } from "./harness.js";

const now = Date.parse("2026-11-26T10:00:00Z");

describe("versions", () => {
  it("compares Salesforce timestamps, ISO dates and numbers", () => {
    expect(compareVersions("2026-11-26T10:00:01.000+0000", "2026-11-26T10:00:05.000Z")).toBe(-1);
    expect(compareVersions("2026-11-26T10:00:05.000+0000", "2026-11-26T10:00:05Z")).toBe(0);
    expect(compareVersions("12", "9")).toBe(1);
    expect(compareVersions("abc", "def")).toBeNull();
  });
  it("calls only older versions stale, and never stale when the order is unknown", () => {
    expect(checkStale("2026-11-26T10:00:01Z", "2026-11-26T10:00:05Z").stale).toBe(true);
    expect(checkStale("2026-11-26T10:00:05Z", "2026-11-26T10:00:05Z").stale).toBe(false);
    expect(checkStale("v2", "v1")).toEqual({ stale: false, unordered: true });
    expect(checkStale("1", null).stale).toBe(false);
  });
});

describe("classification", () => {
  it("sorts results into success, temporary and permanent", () => {
    expect(classify(status(201), now).outcome).toBe("success");
    expect(classify(status(503), now).outcome).toBe("temporary");
    expect(classify(status(429, "", { "Retry-After": "120" }), now)).toMatchObject({ outcome: "temporary", retryAfterMs: 120_000 });
    expect(classify({ kind: "network", error: "reset" }, now).outcome).toBe("temporary");
    expect(classify(status(400, '[{"errorCode":"REQUIRED_FIELD_MISSING","message":"x"}]'), now))
      .toMatchObject({ outcome: "permanent", reason: expect.stringContaining("REQUIRED_FIELD_MISSING") });
    expect(classify(status(400, '[{"errorCode":"UNABLE_TO_LOCK_ROW","message":"x"}]'), now).outcome).toBe("temporary");
    expect(classify(status(404), now).outcome).toBe("permanent");
  });
});

describe("backoff", () => {
  it("waits longer each time, with jitter, and honours a longer Retry-After", () => {
    const mid = () => 0.5;
    expect(SCHEDULE_MS.map((_, i) => retryDelay(i + 1, mid))).toEqual(SCHEDULE_MS);
    expect(retryDelay(99, mid)).toBe(SCHEDULE_MS.at(-1));
    expect(retryDelay(1, () => 0)).toBe(24_000);
    expect(retryDelay(1, () => 0.999)).toBeLessThanOrEqual(36_000);
    expect(retryDelay(1, mid, 600_000)).toBe(600_000);
    expect(retryDelay(1, mid, 1_000)).toBe(30_000);
  });
});

const msg = (payload: unknown, key = "003A"): Message => ({
  id: `sf:Contact:${key}:1`, source: "sf", type: "Contact", key, version: "1", payload,
  status: "pending", receivedAt: now, attempts: 0, nextAttemptAt: null,
});

describe("field map handler", () => {
  it("builds a REST request from the payload, leaving out missing fields", async () => {
    const h = fieldMap({ method: "PUT", path: "/receipts/{Id}", fields: { amount: "Amount__c", city: "Address.City", note: "Note__c" } });
    const r = await h(msg({ Id: "a0B/1", Amount__c: 50, Address: { City: "Chicago" }, Note__c: null }));
    expect(r).toEqual({ operations: [{ method: "PUT", path: "/receipts/a0B%2F1", body: { amount: 50, city: "Chicago", note: null } }] });
  });
  it("upserts into Salesforce on the external id, with a receipt when asked", async () => {
    const h = fieldMap({ object: "Contact", externalId: "App_Id__c", key: "user_id", fields: { LastName: "last" }, receiptFor: { source: "salesforce" } });
    const r = await h(msg({ user_id: "u-9", last: "Okafor" }));
    expect(r).toEqual({ operations: [{
      method: "PATCH", path: "/sobjects/Contact/App_Id__c/u-9", body: { LastName: "Okafor" },
      receipt: { source: "salesforce", type: "Contact", key: "u-9", fields: { LastName: "Okafor" } },
    }] });
  });
  it("refuses a message it can never deliver", async () => {
    const required = fieldMap({ method: "POST", path: "/x", fields: { last: "LastName" }, required: ["last"] });
    await expect(async () => required(msg({ LastName: " " }))).rejects.toBeInstanceOf(PermanentHandlerError);
    const noKey = fieldMap({ object: "Contact", externalId: "App_Id__c", key: "user_id", fields: {} });
    await expect(async () => noKey(msg({}))).rejects.toThrow(/external id/);
    await expect(async () => fieldMap({ method: "PUT", path: "/x/{Id}", fields: {} })(msg({}))).rejects.toThrow(/\{Id\}/);
    await expect(async () => fieldMap({ method: "PUT", path: "/x", fields: {} })(msg(undefined))).rejects.toThrow(/no payload/);
  });
});
