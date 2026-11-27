import { describe, expect, it } from "vitest";
import { sign, verify } from "../src/index.js";

const now = Date.parse("2026-11-26T10:00:00Z");

describe("signatures", () => {
  it("accepts a fresh, correct signature", async () => {
    const header = await sign("s3cret", '{"messages":[]}', now);
    expect(await verify("s3cret", header, '{"messages":[]}', now + 1000)).toEqual({ ok: true });
  });
  it("refuses a changed body, a wrong secret, an old timestamp and a missing header", async () => {
    const header = await sign("s3cret", "a", now);
    expect((await verify("s3cret", header, "b", now)).ok).toBe(false);
    expect((await verify("other", header, "a", now)).ok).toBe(false);
    expect(await verify("s3cret", header, "a", now + 301_000)).toEqual({ ok: false, reason: "signature timestamp outside the allowed window" });
    expect((await verify("s3cret", null, "a", now)).ok).toBe(false);
    expect((await verify("s3cret", "garbage", "a", now)).ok).toBe(false);
  });
});
