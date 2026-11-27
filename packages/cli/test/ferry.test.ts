import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module
import { plan, run } from "../ferry.mjs";

function harness(reply: { status: number; body: unknown }) {
  const seen: { url: string; init: RequestInit }[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  };
  const go = (argv: string[]) => run(argv, { env: { FERRY_URL: "https://mw.example/", FERRY_TOKEN: "t", FERRY_USER: "fasil" }, fetch, out: (s: string) => out.push(s), err: (s: string) => err.push(s) });
  return { seen, out, err, go };
}

describe("ferry", () => {
  it("turns commands into admin requests", () => {
    expect(plan(["dead", "replay", "salesforce:Contact:003A:1", "--note", "fixed"], "fasil"))
      .toEqual({ method: "POST", path: "/dead-letters/salesforce%3AContact%3A003A%3A1/replay", body: { by: "fasil", note: "fixed" } });
    expect(plan(["dead", "list", "--route", "receipts", "--all"], "f")).toEqual({ method: "GET", path: "/dead-letters?state=all&route=receipts" });
    expect(plan(["pause", "--reason", "data load"], "f")).toEqual({ method: "POST", path: "/pause", body: { by: "f", route: undefined, reason: "data load" } });
    expect(plan(["suppress", "--source", "salesforce", "--until", "2026-12-01T18:00:00Z", "--reason", "load"], "f").body)
      .toEqual({ by: "f", source: "salesforce", until: "2026-12-01T18:00:00Z", reason: "load" });
  });

  it("sends the token, prints readable output, and exits 0", async () => {
    const h = harness({ status: 200, body: {
      now: "2026-11-27T10:00:00Z", open: 2, oldestOpenAgeMs: 90_000, openDeadLetters: 1, attemptsLastHour: { total: 10, failed: 1 },
      lastReceived: { salesforce: "2026-11-27T09:59:00.000Z" }, controls: { paused: { "*": { by: "fasil", reason: "load" } }, suppressed: {} },
    } });
    expect(await h.go(["health"])).toBe(0);
    expect(h.seen[0]!.url).toBe("https://mw.example/admin/health");
    expect((h.seen[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer t");
    expect(h.out[0]).toContain("open messages:      2 (oldest 90 s)");
    expect(h.out[0]).toContain("PAUSED everything by fasil: load");
  });

  it("explains usage mistakes without calling the API, and reports API errors", async () => {
    const h = harness({ status: 409, body: { error: "already replayed by fasil" } });
    expect(await h.go(["pause"])).toBe(2);
    expect(h.err[0]).toContain("--reason is required");
    expect(await h.go(["dead", "discard", "x:y:z:1"])).toBe(2);
    expect(h.seen).toHaveLength(0);
    expect(await h.go(["dead", "replay", "x:y:z:1"])).toBe(1);
    expect(h.err.at(-1)).toBe("ferry: 409 already replayed by fasil");
  });

  it("needs a URL and token", async () => {
    const err: string[] = [];
    expect(await run(["health"], { env: {}, out: () => {}, err: (s: string) => err.push(s) })).toBe(2);
    expect(err[0]).toContain("FERRY_URL");
  });
});
