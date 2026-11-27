/**
 * The middleware as a Cloudflare Worker.
 *
 *   POST /messages/{source}   a sender delivers a batch (see core/ingress.ts)
 *   Courier                   a Durable Object per record; its alarm runs the courier
 *   scheduled()               every few minutes: the safety sweep and payload clean-up
 *
 * Messages are stored in D1 first. Then the Worker pokes each record's courier, which sets an
 * alarm for now. The alarm runs the core's `runCourier`, and if a retry is due later, sets the
 * alarm for then. Cloudflare retries an alarm that throws, and the sweep re-pokes any record
 * whose courier should have run but didn't, so a lost poke delays a message without losing it.
 *
 * Usage, in your Worker's entry file:
 *
 *   const mw = createMiddleware({ routes: (env) => [...], sources: (env) => ({...}) });
 *   export default mw.handler;
 *   export const Courier = mw.Courier;
 */
import { DurableObject } from "cloudflare:workers";
import {
  evaluate, receive, runCourier, transitions, TOKEN_HEADER, SIGNATURE_HEADER,
  type AlertConfig, type AlertState, type CourierDeps, type Destination, type FieldMapHandler, type Logger, type Notification,
  type Route, type SourceAuth,
} from "@salesforce-middleware/core";
import { webhookNotifier, type Notifier } from "./notify.js";
import { handleAdmin } from "./admin.js";
import { json } from "./json.js";
import { D1Store } from "./store-d1.js";

export interface MiddlewareEnv {
  DB: D1Database;
  COURIER: DurableObjectNamespace;
  /** Turns on the admin API. Set it with `wrangler secret put ADMIN_TOKEN`. */
  ADMIN_TOKEN?: string;
  /** Where alerts are posted when no `notify` is given: a Slack-compatible webhook. */
  ALERT_WEBHOOK_URL?: string;
}

export interface MiddlewareOptions<E extends MiddlewareEnv> {
  routes: (env: E) => Route[];
  /** Each source's name and how it authenticates. */
  sources: (env: E) => Record<string, SourceAuth>;
  /** Payloads of finished messages are cleared after this many days. Default 14. */
  retainPayloadDays?: number;
  /** Largest request body accepted. Default 1 MB. */
  maxBodyBytes?: number;
  /** Alert rules, and optionally where to send alerts. Without `notify`, ALERT_WEBHOOK_URL is used. */
  alerts?: (env: E) => AlertConfig & { notify?: Notifier };
  /** The cron expression that runs the daily destination checks. Default "0 6 * * *". */
  checkCron?: string;
  log?: Logger;
}

export const SWEEP_GRACE_MS = 60_000;
const DAY = 86_400_000;

export const jsonLog: Logger = (entry) => console.log(JSON.stringify(entry));

interface CourierStub { poke(key: string): Promise<void> }

export function createMiddleware<E extends MiddlewareEnv>(options: MiddlewareOptions<E>) {
  const log = options.log ?? jsonLog;
  let built: { routes: Route[]; sources: Record<string, SourceAuth> } | null = null;

  /** Routes and sources are built once per isolate, from the first env seen. */
  function config(env: E) {
    if (!built) {
      built = { routes: options.routes(env), sources: options.sources(env) };
      registerExpectations(built.routes);
    }
    return built;
  }

  function deps(env: E): CourierDeps {
    const { routes } = config(env);
    return {
      store: new D1Store(env.DB),
      routes: (source, type) => routes.find((r) => r.source === source && r.type === type),
      clock: { now: () => Date.now() },
      random: Math.random,
      log,
    };
  }

  async function poke(env: E, key: string) {
    const stub = env.COURIER.get(env.COURIER.idFromName(key)) as unknown as CourierStub;
    await stub.poke(key);
  }

  /** Pokes every key, logging the ones that fail; the sweep picks those up later. */
  async function pokeAll(env: E, keys: string[]) {
    const results = await Promise.allSettled(keys.map((k) => poke(env, k)));
    results.forEach((r, i) => {
      if (r.status === "rejected") log({ event: "poke_failed", at: Date.now(), courierKey: keys[i], error: String(r.reason) });
    });
  }

  class Courier extends DurableObject<E> {
    private running: Promise<void> | null = null;
    private again = false;

    /** Asks the courier to run now. Safe to call any number of times. */
    async poke(key: string): Promise<void> {
      await this.ctx.storage.put("key", key);
      const current = await this.ctx.storage.getAlarm();
      if (current === null || current > Date.now()) await this.ctx.storage.setAlarm(Date.now());
    }

    /**
     * Runs the courier. Never twice at once: a run requested while one is in progress makes
     * that run go round again when it finishes, so nothing is missed and nothing overlaps.
     */
    async alarm(): Promise<void> {
      if (this.running) {
        this.again = true;
        return this.running;
      }
      this.running = this.drive().finally(() => { this.running = null; });
      return this.running;
    }

    /** Resolves when no run is in progress. For tests and for draining before shutdown. */
    async idle(): Promise<void> {
      while (this.running) await this.running;
    }

    private async drive(): Promise<void> {
      do {
        this.again = false;
        const key = await this.ctx.storage.get<string>("key");
        if (!key) return;
        const run = await runCourier(key, deps(this.env));
        if (run.wakeAt !== null) await this.ctx.storage.setAlarm(run.wakeAt);
      } while (this.again);
    }
  }

  async function fetchHandler(request: Request, env: E): Promise<Response> {
    const url = new URL(request.url);
    const match = /^\/messages\/([A-Za-z0-9_-]{1,64})$/.exec(url.pathname);
    if (match) {
      if (request.method !== "POST") return json(405, { error: "use POST" });
      const max = options.maxBodyBytes ?? 1_000_000;
      if (Number(request.headers.get("content-length") ?? 0) > max) return json(413, { error: `body over ${max} bytes` });
      const body = await request.text();
      if (body.length > max) return json(413, { error: `body over ${max} bytes` });

      const d = deps(env);
      const { sources } = config(env);
      const result = await receive(match[1]!, body, {
        signature: request.headers.get(SIGNATURE_HEADER),
        token: request.headers.get(TOKEN_HEADER),
      }, { ...d, auth: (s) => sources[s] });
      if (!result.ok) return json(result.status, { error: result.error });
      await pokeAll(env, result.courierKeys);
      return json(202, { accepted: result.accepted, duplicates: result.duplicates });
    }
    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) {
      return handleAdmin(request, env.ADMIN_TOKEN, {
        deps: deps(env), routes: config(env).routes, pokeAll: (keys) => pokeAll(env, keys),
      });
    }
    return json(404, { error: "not found" });
  }

  function notifier(env: E, cfg?: { notify?: Notifier }): Notifier | null {
    if (cfg?.notify) return cfg.notify;
    return env.ALERT_WEBHOOK_URL ? webhookNotifier(env.ALERT_WEBHOOK_URL) : null;
  }

  /** Sends notifications, logging each. Returns false if they couldn't be sent. */
  async function send(notify: Notifier | null, notifications: Notification[], now: number): Promise<boolean> {
    for (const n of notifications) log({ event: "alert", at: now, kind: n.kind, id: n.id, message: n.message });
    if (!notify || !notifications.length) return true;
    try {
      await notify(notifications);
      return true;
    } catch (err) {
      log({ event: "alert_send_failed", at: now, error: String(err) });
      return false;
    }
  }

  /** Every few minutes: the safety sweep, payload clean-up, and alerts. */
  async function maintain(env: E, now: number) {
    const store = new D1Store(env.DB);
    const due = await store.dueKeys(now, SWEEP_GRACE_MS, 500);
    await pokeAll(env, due);
    const purged = await store.purgePayloads(now - (options.retainPayloadDays ?? 14) * DAY);

    const cfg = options.alerts?.(env);
    let sent = 0;
    if (cfg) {
      const conditions = evaluate(await store.stats(now), now, cfg);
      const previous = (await store.getSetting<AlertState>("alert_state")) ?? {};
      const { notifications, state } = transitions(conditions, previous, now, cfg);
      // If sending fails, keep the previous state, so the same alerts go out on the next run.
      if (await send(notifier(env, cfg), notifications, now)) {
        await store.setSetting("alert_state", state);
        sent = notifications.length;
      }
    }
    log({ event: "maintenance", at: now, repoked: due.length, payloadsCleared: purged, alertsSent: sent });
  }

  /** Once a day: each destination's own check. Failures are sent as alerts. */
  async function runChecks(env: E, now: number) {
    const byDestination = new Map<Destination, string[]>();
    for (const r of config(env).routes) byDestination.set(r.destination, [...(byDestination.get(r.destination) ?? []), r.name]);
    const results = [];
    for (const [d, routes] of byDestination) {
      const r = d.check ? await d.check().catch((err: unknown) => ({ ok: false, detail: `${d.name}: check failed: ${String(err)}` })) : { ok: true, detail: `${d.name}: has no check` };
      results.push({ destination: d.name, routes, ...r });
    }
    const failures: Notification[] = results.filter((r) => !r.ok)
      .map((r) => ({ kind: "firing", id: `check:${r.destination}`, message: `Daily check failed (routes ${r.routes.join(", ")}): ${r.detail}` }));
    await send(notifier(env, options.alerts?.(env)), failures, now);
    log({ event: "checks", at: now, ok: failures.length === 0, failed: failures.length });
    return results;
  }

  const handler = {
    fetch: fetchHandler,
    async scheduled(controller: ScheduledController, env: E, ctx: ExecutionContext) {
      if (controller.cron === (options.checkCron ?? "0 6 * * *")) ctx.waitUntil(runChecks(env, Date.now()));
      else ctx.waitUntil(maintain(env, Date.now()));
    },
  } satisfies ExportedHandler<E>;

  return { handler, Courier, deps, poke, pokeAll, maintain, runChecks };
}

/**
 * A Salesforce field-map route tells its destination which fields it writes, so the
 * destination's check verifies exactly those, with no separate list to keep in step.
 */
export function registerExpectations(routes: Route[]): void {
  for (const r of routes) {
    const map = (r.handler as Partial<FieldMapHandler>).fieldMap;
    const dest = r.destination as Partial<{ expectFields: (o: string, f: string[], x?: string) => void }>;
    if (map && "object" in map && typeof dest.expectFields === "function") {
      dest.expectFields(map.object, Object.keys(map.fields), map.externalId);
    }
  }
}

export { json };
