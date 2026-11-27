/**
 * The admin API, under /admin. Every request needs `Authorization: Bearer <ADMIN_TOKEN>`; with no
 * ADMIN_TOKEN set, the whole API is switched off. Actions that change something need `by` (who)
 * and a note or reason, which are recorded with the action.
 *
 *   GET  /admin/health
 *   GET  /admin/dead-letters?route=R&state=open|resolved|all
 *   GET  /admin/messages/{id}[?payload=1]
 *   POST /admin/dead-letters/{id}/replay      {by, note}
 *   POST /admin/dead-letters/{id}/discard     {by, note}
 *   POST /admin/dead-letters/replay           {by, note, route?}   every open one, up to 500
 *   POST /admin/pause                         {by, reason, route?}  route defaults to "*" (all)
 *   POST /admin/resume                        {by, route?}
 *   POST /admin/suppress                      {by, reason, source, until}   until: ISO time
 *   POST /admin/unsuppress                    {by, source}
 *   GET  /admin/check                         each destination's own check
 */
import {
  ControlError, discard, equalTime, pause, replay, resume, suppress, unsuppress,
  type CourierDeps, type Destination, type Route,
} from "@salesforce-middleware/core";
import { json } from "./json.js";

export interface AdminContext {
  deps: CourierDeps;
  routes: Route[];
  pokeAll: (keys: string[]) => Promise<void>;
}

export async function handleAdmin(request: Request, adminToken: string | undefined, ctx: AdminContext): Promise<Response> {
  if (!adminToken) return json(503, { error: "the admin API is off: set the ADMIN_TOKEN secret to turn it on" });
  const given = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!given || !equalTime(given, adminToken)) return json(401, { error: "wrong or missing admin token" });

  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/admin/, "") || "/";
  const { store, clock, log } = ctx.deps;
  const method = request.method;

  try {
    if (method === "GET" && path === "/health") {
      const now = clock.now();
      const stats = await store.stats(now);
      return json(200, {
        now: new Date(now).toISOString(),
        open: stats.openCount,
        oldestOpenAgeMs: stats.oldestOpenAt === null ? null : now - stats.oldestOpenAt,
        openDeadLetters: stats.openDeadLetters,
        attemptsLastHour: stats.attemptsLastHour,
        lastReceived: Object.fromEntries(Object.entries(stats.lastReceived).map(([s, t]) => [s, new Date(t).toISOString()])),
        controls: await store.getControls(),
      });
    }

    if (method === "GET" && path === "/dead-letters") {
      const state = url.searchParams.get("state") ?? "open";
      const route = url.searchParams.get("route") ?? undefined;
      const open = state === "all" ? undefined : state !== "resolved";
      return json(200, { deadLetters: await store.deadLetters({ ...(route ? { route } : {}), ...(open === undefined ? {} : { open }) }) });
    }

    let m = /^\/messages\/([^/]+)$/.exec(path);
    if (method === "GET" && m) {
      const id = decodeURIComponent(m[1]!);
      const message = await store.getMessage(id);
      if (!message) return json(404, { error: `no message ${id}` });
      const { payload, ...meta } = message;
      return json(200, {
        message: url.searchParams.get("payload") === "1" ? message : { ...meta, hasPayload: payload !== undefined },
        attempts: await store.attempts(id),
        deadLetter: await store.getDeadLetter(id),
      });
    }

    if (method === "GET" && path === "/check") {
      const unique = new Map<Destination, string[]>();
      for (const r of ctx.routes) unique.set(r.destination, [...(unique.get(r.destination) ?? []), r.name]);
      const results = [];
      for (const [d, routes] of unique) {
        const r = d.check ? await d.check() : { ok: true, detail: `${d.name}: has no check` };
        results.push({ destination: d.name, routes, ...r });
      }
      return json(results.every((r) => r.ok) ? 200 : 500, { ok: results.every((r) => r.ok), results });
    }

    if (method !== "POST") return json(404, { error: "not found" });
    const body = await readBody(request);
    const by = text(body.by, "by");

    m = /^\/dead-letters\/([^/]+)\/(replay|discard)$/.exec(path);
    if (m) {
      const id = decodeURIComponent(m[1]!);
      const note = text(body.note, "note", m[2] === "replay");
      const key = m[2] === "replay"
        ? await replay(store, clock, log, id, { by, note })
        : await discard(store, clock, log, id, { by, note });
      await ctx.pokeAll([key]);
      return json(200, { [m[2] === "replay" ? "replayed" : "discarded"]: id });
    }

    if (path === "/dead-letters/replay") {
      const note = text(body.note, "note", true);
      const route = typeof body.route === "string" ? body.route : undefined;
      const open = (await store.deadLetters({ open: true, ...(route ? { route } : {}) })).slice(0, 500);
      const keys = new Set<string>();
      for (const d of open) keys.add(await replay(store, clock, log, d.messageId, { by, note }));
      await ctx.pokeAll([...keys]);
      return json(200, { replayed: open.length });
    }

    if (path === "/pause") {
      await pause(store, clock, log, routeName(body), { by, reason: text(body.reason, "reason") });
      return json(200, { paused: routeName(body) });
    }
    if (path === "/resume") {
      await resume(store, clock, log, routeName(body), by);
      await ctx.pokeAll(await store.openKeys(1000));
      return json(200, { resumed: routeName(body) });
    }
    if (path === "/suppress") {
      const until = Date.parse(text(body.until, "until"));
      if (Number.isNaN(until)) throw new ControlError("until must be an ISO date and time, such as 2026-12-01T18:00:00Z");
      await suppress(store, clock, log, text(body.source, "source"), until, { by, reason: text(body.reason, "reason") });
      return json(200, { suppressed: body.source, until: new Date(until).toISOString() });
    }
    if (path === "/unsuppress") {
      await unsuppress(store, clock, log, text(body.source, "source"), by);
      return json(200, { unsuppressed: body.source });
    }
    return json(404, { error: "not found" });
  } catch (err) {
    if (err instanceof ControlError) return json(409, { error: err.message });
    if (err instanceof BadRequest) return json(400, { error: err.message });
    throw err;
  }
}

class BadRequest extends Error {}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await request.json();
    if (typeof body === "object" && body !== null && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch { /* falls through */ }
  throw new BadRequest("send a JSON object");
}

function text(v: unknown, name: string, optional = false): string {
  if (typeof v === "string" && v.trim()) return v.trim();
  if (optional && (v === undefined || v === "")) return "";
  throw new BadRequest(`"${name}" is required`);
}

function routeName(body: Record<string, unknown>): string {
  return typeof body.route === "string" && body.route.trim() ? body.route.trim() : "*";
}
