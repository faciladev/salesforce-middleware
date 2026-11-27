import { describe, expect, it } from "vitest";
import { fieldMap, runCourier } from "@salesforce-middleware/core";
import { apiKey, basic, bearer, combine, oauthClientCredentials, rest, signed } from "../src/index.js";
import { setup } from "../../core/test/harness.js";
import { fakeFetch, json } from "./fakefetch.js";

const ctx = { idempotencyKey: "salesforce:Donation__c:a01:1" };

describe("REST destination: requests", () => {
  it("sends JSON to the joined URL with the idempotency key and auth", async () => {
    const f = fakeFetch([json(201, { id: "r1" })]);
    const d = rest({ baseUrl: "https://api.example.org/v2", auth: bearer("tok"), headers: { "X-Client": "mw" }, fetch: f.fetch });
    const r = await d.send({ method: "PUT", path: "/receipts/a01", body: { amount: 50 } }, ctx);
    expect(r).toMatchObject({ kind: "response", status: 201, body: '{"id":"r1"}' });
    expect(f.seen[0]).toEqual({
      url: "https://api.example.org/v2/receipts/a01", method: "PUT", body: '{"amount":50}',
      headers: {
        accept: "application/json", "content-type": "application/json", "x-client": "mw",
        authorization: "Bearer tok", "idempotency-key": ctx.idempotencyKey,
      },
    });
  });

  it("refuses paths that would leave the base URL, without sending", async () => {
    const f = fakeFetch();
    const d = rest({ baseUrl: "https://api.example.org/v2", fetch: f.fetch });
    for (const path of ["//evil.example/x", "/../admin", "https://evil.example/", "receipts"]) {
      const r = await d.send({ method: "POST", path }, ctx);
      expect(r).toMatchObject({ kind: "response", status: 400 });
    }
    expect(f.seen).toHaveLength(0);
    expect(() => rest({ baseUrl: "http://api.example.org" })).toThrow(/https/);
  });

  it("turns slow answers into timeouts and failed connections into network errors", async () => {
    const f = fakeFetch(["hang", new TypeError("connection reset")]);
    const d = rest({ baseUrl: "https://api.example.org", timeoutMs: 20, fetch: f.fetch });
    expect(await d.send({ method: "GET", path: "/x" }, ctx)).toEqual({ kind: "timeout", error: "no response within 20 ms" });
    expect(await d.send({ method: "GET", path: "/x" }, ctx)).toEqual({ kind: "network", error: "connection reset" });
  });

  it("can leave out the idempotency header, or use another name", async () => {
    const f = fakeFetch();
    await rest({ baseUrl: "https://a.example", idempotencyHeader: null, fetch: f.fetch }).send({ method: "POST", path: "/x" }, ctx);
    await rest({ baseUrl: "https://a.example", idempotencyHeader: "X-Request-Id", fetch: f.fetch }).send({ method: "POST", path: "/x" }, ctx);
    expect(f.seen[0]!.headers["idempotency-key"]).toBeUndefined();
    expect(f.seen[1]!.headers["x-request-id"]).toBe(ctx.idempotencyKey);
  });
});

describe("auth helpers", () => {
  const req = { body: "{}", now: Date.parse("2026-11-26T10:00:00Z") };
  it("build the right headers", async () => {
    expect(await basic("u", "p").headers(req)).toEqual({ authorization: `Basic ${btoa("u:p")}` });
    expect(await apiKey("X-API-Key", () => "k").headers(req)).toEqual({ "x-api-key": "k" });
    expect((await signed("s").headers(req))["x-signature"]).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(Object.keys(await combine(apiKey("x-api-key", "k"), signed("s")).headers(req))).toEqual(["x-api-key", "x-signature"]);
  });

  it("OAuth client credentials: one token request, reused until it nearly expires", async () => {
    let t = 0;
    const tokens = fakeFetch([json(200, { access_token: "A", expires_in: 3600 }), json(200, { access_token: "B", expires_in: 3600 })]);
    const auth = oauthClientCredentials({ tokenUrl: "https://id.example/token", clientId: "c", clientSecret: "s", fetch: tokens.fetch, now: () => t });
    const [a, b] = await Promise.all([auth.headers(req), auth.headers(req)]);
    expect([a.authorization, b.authorization]).toEqual(["Bearer A", "Bearer A"]);
    expect(tokens.seen).toHaveLength(1);
    expect(tokens.seen[0]!.body).toBe("grant_type=client_credentials&client_id=c&client_secret=s");
    t = 3_600_000 - 59_000; // inside the 60 s renewal margin
    expect((await auth.headers(req)).authorization).toBe("Bearer B");
  });

  it("a refused token is thrown away and the 401 is retried, not dead-lettered", async () => {
    const tokens = fakeFetch([json(200, { access_token: "old" }), json(200, { access_token: "new" })]);
    const api = fakeFetch([new Response("expired", { status: 401 }), json(200, {})]);
    const d = rest({
      baseUrl: "https://api.example.org", fetch: api.fetch,
      auth: oauthClientCredentials({ tokenUrl: "https://id.example/token", clientId: "c", clientSecret: "s", fetch: tokens.fetch }),
    });
    const first = await d.send({ method: "POST", path: "/x" }, ctx);
    expect(d.classify(first)).toMatchObject({ outcome: "temporary" });
    await d.send({ method: "POST", path: "/x" }, ctx);
    expect(api.seen.map((s) => s.headers.authorization)).toEqual(["Bearer old", "Bearer new"]);
    // Without refreshable auth, a 401 is left to the default rules (permanent).
    const plain = rest({ baseUrl: "https://api.example.org", auth: bearer("x"), fetch: fakeFetch().fetch });
    expect(plain.classify({ kind: "response", status: 401, headers: {}, body: "" })).toBeUndefined();
  });
});

describe("check", () => {
  it("reports the health path's answer", async () => {
    const d = rest({ baseUrl: "https://api.example.org", healthPath: "/health", fetch: fakeFetch([new Response("down", { status: 503 })]).fetch });
    expect(await d.check()).toEqual({ ok: false, detail: "api.example.org: /health answered 503" });
  });
});

describe("with the courier", () => {
  it("retries a 503 with the same idempotency key, and keeps error bodies out of the log", async () => {
    const api = fakeFetch([
      json(503, {}, { "retry-after": "60" }),
      json(422, { error: "email maya@example.org is invalid" }),
    ]);
    const t = setup({
      routes: () => [{
        name: "receipts", source: "salesforce", type: "Donation__c",
        destination: rest({ baseUrl: "https://api.example.org", fetch: api.fetch }),
        handler: fieldMap({ method: "PUT", path: "/receipts/{key}", fields: { amount: "Amount__c" } }),
      }],
    });
    await t.send([{ type: "Donation__c", key: "a01", version: "1", payload: { Amount__c: 50 } }]);
    const key = "salesforce:Donation__c:a01";
    const first = await runCourier(key, t.deps);
    expect(first.wakeAt).toBe(t.clock.now() + 60_000); // Retry-After beat the 30 s default
    t.clock.t = first.wakeAt!;
    await runCourier(key, t.deps);

    expect(api.seen.map((s) => s.headers["idempotency-key"])).toEqual(["salesforce:Donation__c:a01:1", "salesforce:Donation__c:a01:1"]);
    const dead = await t.store.getDeadLetter("salesforce:Donation__c:a01:1");
    expect(dead!.reason).toContain("maya@example.org"); // the person fixing it can see why
    expect(JSON.stringify(t.logs)).not.toContain("maya@example.org"); // the log never does
  });
});
