import { beforeAll, describe, expect, it } from "vitest";
import { fieldMap, runCourier } from "@salesforce-middleware/core";
import { salesforce, signJwt, type SalesforceConfig } from "../src/index.js";
import { setup } from "../../core/test/harness.js";
import { fakeFetch, json, type Answer, type Seen } from "./fakefetch.js";

const ORG = "00D5g000000ABCDEAA";
const LOGIN = "https://login.salesforce.com";
const INSTANCE = "https://acme.my.salesforce.com";
let pem = "";
let publicKey: CryptoKey;

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true, ["sign", "verify"],
  );
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der)).replace(/.{64}/g, "$&\n")}\n-----END PRIVATE KEY-----\n`;
  publicKey = pair.publicKey;
});

const token = (org = ORG, accessToken = "tok1") =>
  json(200, { access_token: accessToken, instance_url: INSTANCE, id: `${LOGIN}/id/${org}/0055g00000XYZ12AAA`, token_type: "Bearer" });

function sf(answers: Answer[], extra: Partial<SalesforceConfig> = {}) {
  const f = fakeFetch(answers);
  const d = salesforce({ loginUrl: LOGIN, clientId: "consumer-key", username: "integration@acme.org", privateKey: () => pem, orgId: ORG, fetch: f.fetch, ...extra });
  return { d, seen: f.seen };
}

const upsert = { method: "PATCH" as const, path: "/sobjects/Contact/App_Id__c/u-9", body: { LastName: "Okafor" } };

describe("Salesforce: login", () => {
  it("logs in with a correctly signed JWT and reuses the session", async () => {
    const { d, seen } = sf([token(), new Response(null, { status: 204 }), new Response(null, { status: 204 })]);
    await d.send(upsert);
    await d.send(upsert);
    expect(seen.map((s) => s.url)).toEqual([
      `${LOGIN}/services/oauth2/token`,
      `${INSTANCE}/services/data/v62.0/sobjects/Contact/App_Id__c/u-9`,
      `${INSTANCE}/services/data/v62.0/sobjects/Contact/App_Id__c/u-9`,
    ]);
    const assertion = new URLSearchParams(seen[0]!.body).get("assertion")!;
    const [h, c, s] = assertion.split(".");
    const unb64 = (x: string) => Uint8Array.from(atob(x.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0));
    expect(JSON.parse(new TextDecoder().decode(unb64(c!)))).toMatchObject({ iss: "consumer-key", sub: "integration@acme.org", aud: LOGIN });
    expect(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", publicKey, unb64(s!), new TextEncoder().encode(`${h}.${c}`))).toBe(true);
    expect(seen[1]!.headers.authorization).toBe("Bearer tok1");
  });

  it("refuses to write anything to an org other than the configured one", async () => {
    const { d, seen } = sf([token("00D5g000000ZZZZZZZ")]);
    const r = await d.send(upsert);
    expect(r).toMatchObject({ kind: "response", status: 400, body: expect.stringContaining("logged in to org 00D5g000000ZZZZZZZ") });
    expect(seen).toHaveLength(1); // only the login
  });

  it("logs in again after a 401, and treats it as temporary", async () => {
    const { d, seen } = sf([token("00D5g000000ABCD", "old"), json(401, [{ errorCode: "INVALID_SESSION_ID", message: "expired" }]), token(ORG, "new"), new Response(null, { status: 204 })]);
    const first = await d.send(upsert);
    expect(d.classify(first)).toMatchObject({ outcome: "temporary" });
    await d.send(upsert);
    expect(seen.filter((s) => s.url.includes("/sobjects/")).map((s) => s.headers.authorization)).toEqual(["Bearer old", "Bearer new"]);
  });

  it("explains a PKCS#1 key instead of failing obscurely", async () => {
    await expect(signJwt({}, "-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----")).rejects.toThrow(/openssl pkcs8/);
  });
});

describe("Salesforce: writes", () => {
  it("refuses plain inserts unless allowed", async () => {
    const { d, seen } = sf([]);
    const r = await d.send({ method: "POST", path: "/sobjects/Contact", body: {} });
    expect(r).toMatchObject({ status: 400, body: expect.stringContaining("upsert on an external id") });
    expect(seen).toHaveLength(0);
    const allowed = sf([token(), json(201, { id: "003", success: true })], { allowCreate: true });
    expect(await allowed.d.send({ method: "POST", path: "/sobjects/Contact", body: {} })).toMatchObject({ status: 201 });
  });

  it("reads failures hidden inside 200 responses", async () => {
    const { d } = sf([]);
    const composite = (items: { httpStatusCode: number; body: unknown }[]) =>
      ({ kind: "response" as const, status: 200, headers: {}, body: JSON.stringify({ compositeResponse: items }) });
    expect(d.classify(composite([{ httpStatusCode: 201, body: {} }]))).toBeUndefined();
    expect(d.classify(composite([
      { httpStatusCode: 400, body: [{ errorCode: "REQUIRED_FIELD_MISSING", message: "x" }] },
      { httpStatusCode: 400, body: [{ errorCode: "PROCESSING_HALTED", message: "x" }] },
    ]))).toMatchObject({ outcome: "permanent", reason: "2 record(s) failed inside a 200 response: REQUIRED_FIELD_MISSING" });
    expect(d.classify(composite([{ httpStatusCode: 400, body: [{ errorCode: "UNABLE_TO_LOCK_ROW", message: "x" }] }])))
      .toMatchObject({ outcome: "temporary" });
    const collection = { kind: "response" as const, status: 200, headers: {}, body: JSON.stringify([{ success: true }, { success: false, errors: [{ statusCode: "DUPLICATE_VALUE" }] }]) };
    expect(d.classify(collection)).toMatchObject({ outcome: "permanent", reason: expect.stringContaining("DUPLICATE_VALUE") });
    expect(d.classify({ kind: "response", status: 300, headers: {}, body: "[]" })).toMatchObject({ outcome: "permanent" });
  });

  it("delivers a field-map upsert through the courier", async () => {
    const { d, seen } = sf([token(), json(400, [{ errorCode: "UNABLE_TO_LOCK_ROW", message: "locked" }]), new Response(null, { status: 204 })]);
    const t = setup({ routes: () => [{
      name: "signups", source: "webapp", type: "signup", destination: d,
      handler: fieldMap({ object: "Contact", externalId: "App_Id__c", fields: { LastName: "last" } }),
    }] });
    await t.send([{ type: "signup", key: "u-9", version: "1", payload: { last: "Okafor" } }], "webapp");
    const first = await runCourier("webapp:signup:u-9", t.deps);
    expect(first.wakeAt).not.toBeNull(); // a locked row is worth retrying
    t.clock.t = first.wakeAt!;
    await runCourier("webapp:signup:u-9", t.deps);
    expect(await t.statusOf("webapp:signup:u-9:1")).toBe("delivered");
    expect(seen.filter((s: Seen) => s.method === "PATCH").map((s) => JSON.parse(s.body!))).toEqual([{ LastName: "Okafor" }, { LastName: "Okafor" }]);
  });
});

describe("Salesforce: check", () => {
  const describeContact = json(200, { fields: [
    { name: "LastName", updateable: true, createable: true, externalId: false },
    { name: "App_Id__c", updateable: true, createable: true, externalId: false },
    { name: "Score__c", updateable: false, createable: false, externalId: false },
  ] });

  it("names every field the integration user can't see or write, and a missing external id flag", async () => {
    const { d } = sf([token(), describeContact], {
      expect: { Contact: { fields: ["LastName", "lastname", "Hidden__c", "Score__c"], externalId: "App_Id__c" } },
    });
    const r = await d.check();
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("Contact.Hidden__c: not visible to the integration user (field-level security), or doesn't exist");
    expect(r.detail).toContain("Contact.lastname: the org spells it LastName");
    expect(r.detail).toContain("Contact.Score__c: the integration user can read it but not write it");
    expect(r.detail).toContain("Contact.App_Id__c: isn't marked as an external id");
  });

  it("passes when everything is in order, and reports a wrong org", async () => {
    const good = json(200, { fields: [
      { name: "LastName", updateable: true, createable: true, externalId: false },
      { name: "App_Id__c", updateable: true, createable: true, externalId: true },
    ] });
    expect(await sf([token(), good], { expect: { Contact: { fields: ["LastName"], externalId: "App_Id__c" } } }).d.check())
      .toMatchObject({ ok: true, detail: expect.stringContaining("1 object(s) checked") });
    expect(await sf([token("00D000000000001AAA")]).d.check()).toMatchObject({ ok: false, detail: expect.stringContaining("nothing was written") });
  });
});

describe("Salesforce: checks follow the routes", () => {
  it("merges the fields each route writes", () => {
    const d = salesforce({ loginUrl: LOGIN, clientId: "c", username: "u", privateKey: "x", orgId: ORG });
    d.expectFields("Contact", ["LastName"], "App_Id__c");
    d.expectFields("Contact", ["Email", "LastName"]);
    expect((d as unknown as { cfg: { expect: unknown } }).cfg.expect).toEqual({ Contact: { fields: ["LastName", "Email"], externalId: "App_Id__c" } });
  });
});
