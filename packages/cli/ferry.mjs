#!/usr/bin/env node
/**
 * ferry: the command line for the middleware's admin API.
 *
 * Set FERRY_URL (the Worker's address) and FERRY_TOKEN (its ADMIN_TOKEN), or pass --url and
 * --token. Actions are recorded under FERRY_USER, or your login name; override with --by.
 */
import { userInfo } from "node:os";

const HELP = `ferry: operate the middleware

  ferry health
  ferry dead list [--route R] [--resolved | --all]
  ferry dead show <message-id> [--payload]
  ferry dead replay <message-id> [--note "..."]
  ferry dead replay --all [--route R] [--note "..."]
  ferry dead discard <message-id> --note "why"
  ferry pause [--route R] --reason "why"        messages are kept, not delivered
  ferry resume [--route R]
  ferry suppress --source S --until 2026-12-01T18:00:00Z --reason "why"
  ferry unsuppress --source S
  ferry check

Options: --url, --token, --by, --json (print the raw response)
Environment: FERRY_URL, FERRY_TOKEN, FERRY_USER`;

export function parse(argv) {
  const args = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const name = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) flags[name] = true;
      else { flags[name] = next; i++; }
    } else args.push(a);
  }
  return { args, flags };
}

class UsageError extends Error {}

function need(flags, name, why) {
  const v = flags[name];
  if (typeof v !== "string" || !v.trim()) throw new UsageError(`--${name} is required${why ? `: ${why}` : ""}`);
  return v;
}

/** Turns a command line into one admin API request. */
export function plan(argv, by) {
  const { args, flags } = parse(argv);
  const [cmd, sub, id] = args;
  const route = typeof flags.route === "string" ? flags.route : undefined;
  const enc = (s) => encodeURIComponent(s);
  switch (cmd) {
    case "health": return { method: "GET", path: "/health" };
    case "check": return { method: "GET", path: "/check" };
    case "pause": return { method: "POST", path: "/pause", body: { by, route, reason: need(flags, "reason", "say why delivery is paused") } };
    case "resume": return { method: "POST", path: "/resume", body: { by, route } };
    case "suppress": return { method: "POST", path: "/suppress", body: {
      by, source: need(flags, "source"), until: need(flags, "until", "an ISO time"), reason: need(flags, "reason"),
    } };
    case "unsuppress": return { method: "POST", path: "/unsuppress", body: { by, source: need(flags, "source") } };
    case "dead":
      if (sub === "list") {
        const state = flags.all ? "all" : flags.resolved ? "resolved" : "open";
        const q = new URLSearchParams({ state, ...(route ? { route } : {}) });
        return { method: "GET", path: `/dead-letters?${q}` };
      }
      if (sub === "show" && id) return { method: "GET", path: `/messages/${enc(id)}${flags.payload ? "?payload=1" : ""}` };
      if (sub === "replay" && flags.all) return { method: "POST", path: "/dead-letters/replay", body: { by, route, note: flags.note || "" } };
      if (sub === "replay" && id) return { method: "POST", path: `/dead-letters/${enc(id)}/replay`, body: { by, note: flags.note || "" } };
      if (sub === "discard" && id) return { method: "POST", path: `/dead-letters/${enc(id)}/discard`, body: { by, note: need(flags, "note", "say why it's discarded") } };
      throw new UsageError("dead: use list, show <id>, replay <id> | --all, or discard <id>");
    default:
      throw new UsageError(cmd ? `unknown command "${cmd}"` : "no command given");
  }
}

const fmtTime = (iso) => (iso ? iso.replace("T", " ").replace(/\.\d+Z$/, "Z") : "-");
const ago = (ms) => (ms === null ? "-" : ms < 120_000 ? `${Math.round(ms / 1000)} s` : ms < 7_200_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 3_600_000)} h`);

/** Human-readable output for each kind of answer. */
export function render(req, data) {
  if (req.path === "/health") {
    const lines = [
      `open messages:      ${data.open}${data.open ? ` (oldest ${ago(data.oldestOpenAgeMs)})` : ""}`,
      `dead letters:       ${data.openDeadLetters}`,
      `attempts last hour: ${data.attemptsLastHour.total} (${data.attemptsLastHour.failed} failed)`,
    ];
    for (const [s, t] of Object.entries(data.lastReceived)) lines.push(`last from ${s}: ${fmtTime(t)}`);
    for (const [r, p] of Object.entries(data.controls.paused)) lines.push(`PAUSED ${r === "*" ? "everything" : r} by ${p.by}: ${p.reason}`);
    for (const [s, p] of Object.entries(data.controls.suppressed)) lines.push(`SUPPRESSED ${s} until ${new Date(p.until).toISOString()} by ${p.by}: ${p.reason}`);
    return lines.join("\n");
  }
  if (req.path.startsWith("/dead-letters?")) {
    if (!data.deadLetters.length) return "No dead letters.";
    return data.deadLetters.map((d) =>
      `${d.messageId}\n  route ${d.route} · ${new Date(d.at).toISOString()}${d.resolved ? ` · ${d.resolved.action} by ${d.resolved.by}` : ""}\n  ${d.reason}`,
    ).join("\n");
  }
  if (req.path.startsWith("/messages/")) {
    const m = data.message;
    const lines = [`${m.id}  ${m.status}  (${m.attempts} attempt${m.attempts === 1 ? "" : "s"})`];
    for (const a of data.attempts) lines.push(`  #${a.number} ${new Date(a.at).toISOString()} ${a.outcome} ${a.status ?? ""} ${a.reason}`);
    if (data.deadLetter) lines.push(`  dead letter: ${data.deadLetter.reason}`);
    if ("payload" in m) lines.push(`  payload: ${JSON.stringify(m.payload)}`);
    return lines.join("\n");
  }
  if (req.path === "/check") {
    return data.results.map((r) => `${r.ok ? "ok  " : "FAIL"} ${r.detail}`).join("\n");
  }
  return Object.entries(data).map(([k, v]) => `${k}: ${v}`).join("\n");
}

export async function run(argv, { env = process.env, fetch: doFetch = fetch, out = console.log, err = console.error } = {}) {
  if (!argv.length || argv[0] === "help" || argv.includes("--help")) { out(HELP); return 0; }
  const { flags } = parse(argv);
  const url = flags.url || env.FERRY_URL;
  const token = flags.token || env.FERRY_TOKEN;
  const by = typeof flags.by === "string" ? flags.by : env.FERRY_USER || userInfo().username;
  try {
    if (!url) throw new UsageError("set FERRY_URL or pass --url");
    if (!token) throw new UsageError("set FERRY_TOKEN or pass --token");
    const req = plan(argv, by);
    const res = await doFetch(`${url.replace(/\/$/, "")}/admin${req.path}`, {
      method: req.method,
      headers: { authorization: `Bearer ${token}`, ...(req.body ? { "content-type": "application/json" } : {}) },
      ...(req.body ? { body: JSON.stringify(req.body) } : {}),
    });
    const data = await res.json().catch(() => ({}));
    if (flags.json) out(JSON.stringify(data, null, 2));
    else if (res.ok || req.path === "/check") out(render(req, data));
    if (!res.ok) {
      if (!flags.json && req.path !== "/check") err(`ferry: ${res.status} ${data.error ?? ""}`.trim());
      return 1;
    }
    return 0;
  } catch (e) {
    if (e instanceof UsageError) { err(`ferry: ${e.message}\n\n${HELP}`); return 2; }
    err(`ferry: ${e.message}`);
    return 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("/ferry")) {
  run(process.argv.slice(2)).then((code) => process.exit(code));
}
