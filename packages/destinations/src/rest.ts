/**
 * Any REST API as a destination.
 *
 * Every request carries the message's idempotency key (`Idempotency-Key` by default), the same
 * on every attempt, so an API that honours it never acts twice on one message. Requests that
 * take too long are abandoned and count as temporary failures. The handler only supplies a
 * path; a path that would leave the configured base URL is refused, so a field value can't
 * redirect a request to another host.
 */
import type { Classification, Destination, Operation, SendResult } from "@salesforce-middleware/core";
import type { Auth } from "./auth.js";

export const MAX_BODY_CHARS = 64 * 1024;

export interface RestConfig {
  /** Origin and optional path prefix, such as `https://api.example.org/v2`. */
  baseUrl: string;
  name?: string;
  auth?: Auth;
  /** Sent on every request. */
  headers?: Record<string, string>;
  /** Default 10 s. */
  timeoutMs?: number;
  /** Header for the idempotency key; null to leave it out. Default `Idempotency-Key`. */
  idempotencyHeader?: string | null;
  /** Path answered with 2xx when the API is up, for `check`. */
  healthPath?: string;
  /** For tests and for runtimes with their own fetch. */
  fetch?: typeof fetch;
  now?: () => number;
}

export class RestDestination implements Destination {
  readonly name: string;
  private readonly base: URL;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly cfg: RestConfig) {
    this.base = new URL(cfg.baseUrl.endsWith("/") ? cfg.baseUrl : `${cfg.baseUrl}/`);
    if (this.base.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(this.base.hostname)) {
      throw new Error(`${cfg.baseUrl}: use https, except for localhost`);
    }
    this.name = cfg.name ?? this.base.host;
    this.fetcher = cfg.fetch ?? ((input, init) => fetch(input, init));
    this.now = cfg.now ?? Date.now;
  }

  /** The full URL for a path, or an error if it would leave the base URL. */
  url(path: string): URL {
    if (!path.startsWith("/") || path.startsWith("//")) throw new Error(`path must start with a single "/": ${path}`);
    const url = new URL(`.${path}`, this.base);
    if (url.origin !== this.base.origin || !url.pathname.startsWith(this.base.pathname)) {
      throw new Error(`path leaves ${this.base.href}: ${path}`);
    }
    return url;
  }

  async send(op: Operation, ctx: { idempotencyKey: string }): Promise<SendResult> {
    let url: URL;
    try {
      url = this.url(op.path);
    } catch (err) {
      // A bad path is a handler bug, not a network problem. Report it as a refusal.
      return { kind: "response", status: 400, headers: {}, body: `not sent: ${(err as Error).message}` };
    }
    const body = op.body === undefined ? undefined : typeof op.body === "string" ? op.body : JSON.stringify(op.body);
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined && typeof op.body !== "string") headers["content-type"] = "application/json";
    Object.assign(headers, lower(this.cfg.headers), lower(op.headers));
    if (this.cfg.auth) Object.assign(headers, await this.cfg.auth.headers({ body: body ?? "", now: this.now() }));
    const idem = this.cfg.idempotencyHeader === undefined ? "idempotency-key" : this.cfg.idempotencyHeader;
    if (idem) headers[idem.toLowerCase()] = ctx.idempotencyKey;

    const controller = new AbortController();
    const timeoutMs = this.cfg.timeoutMs ?? 10_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetcher(url.toString(), { method: op.method, headers, body, signal: controller.signal });
      const text = await res.text();
      if (res.status === 401) this.cfg.auth?.invalidate?.();
      return {
        kind: "response",
        status: res.status,
        headers: headersOf(res.headers),
        body: text.length > MAX_BODY_CHARS ? text.slice(0, MAX_BODY_CHARS) : text,
      };
    } catch (err) {
      if (controller.signal.aborted) return { kind: "timeout", error: `no response within ${timeoutMs} ms` };
      return { kind: "network", error: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timer);
    }
  }

  /** A 401 after a refreshable token is thrown away is worth another try with a new one. */
  classify = (result: SendResult): Classification | undefined => {
    if (result.kind === "response" && result.status === 401 && this.cfg.auth?.refreshable) {
      return { outcome: "temporary", reason: "401: the token was refused; retrying with a new one" };
    }
    return undefined;
  };

  check = async (): Promise<{ ok: boolean; detail: string }> => {
    if (!this.cfg.healthPath) return { ok: true, detail: `${this.name}: no health path configured, not checked` };
    const r = await this.send({ method: "GET", path: this.cfg.healthPath }, { idempotencyKey: `check-${this.now()}` });
    if (r.kind !== "response") return { ok: false, detail: `${this.name}: ${r.error}` };
    const ok = r.status >= 200 && r.status < 300;
    return { ok, detail: `${this.name}: ${this.cfg.healthPath} answered ${r.status}` };
  };
}

export function rest(cfg: RestConfig): RestDestination {
  return new RestDestination(cfg);
}

function headersOf(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  h.forEach((value, name) => { out[name.toLowerCase()] = value; });
  return out;
}

function lower(h: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(h ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
}
