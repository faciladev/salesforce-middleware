/**
 * How a destination proves who's calling. Each helper returns headers to add to a request.
 *
 * `refreshable` auth (OAuth tokens) can be thrown away when the API answers 401, so the next
 * attempt fetches a fresh token instead of failing with the old one until it's a dead letter.
 */
import { sign } from "@salesforce-middleware/core";

export interface Auth {
  headers(request: { body: string; now: number }): Promise<Record<string, string>>;
  /** Forget a cached token, after the API refused it. */
  invalidate?: () => void;
  readonly refreshable?: boolean;
}

export type Secret = string | (() => string | Promise<string>);
const resolve = async (s: Secret) => (typeof s === "function" ? s() : s);

/** `Authorization: Bearer <token>`. The token can come from a function, for rotating secrets. */
export function bearer(token: Secret): Auth {
  return { headers: async () => ({ authorization: `Bearer ${await resolve(token)}` }) };
}

/** HTTP Basic authentication. */
export function basic(username: string, password: Secret): Auth {
  return {
    headers: async () => ({ authorization: `Basic ${btoa(`${username}:${await resolve(password)}`)}` }),
  };
}

/** A key in a header of the API's choosing, such as `x-api-key`. */
export function apiKey(header: string, value: Secret): Auth {
  return { headers: async () => ({ [header.toLowerCase()]: await resolve(value) }) };
}

/**
 * Signs each request the same way the middleware checks incoming ones (`x-signature`), for a
 * receiver that verifies with a shared secret. Another instance of this middleware, for example.
 */
export function signed(secret: Secret, header = "x-signature"): Auth {
  return { headers: async ({ body, now }) => ({ [header]: await sign(await resolve(secret), body, now) }) };
}

/** Several kinds at once, such as an API key plus a signature. */
export function combine(...parts: Auth[]): Auth {
  return {
    headers: async (req) => Object.assign({}, ...(await Promise.all(parts.map((p) => p.headers(req))))),
    invalidate: () => parts.forEach((p) => p.invalidate?.()),
    refreshable: parts.some((p) => p.refreshable),
  };
}

export interface ClientCredentials {
  tokenUrl: string;
  clientId: string;
  clientSecret: Secret;
  scope?: string;
  /** Used for the token request. Defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Renew this long before the token expires. Default 60 s. */
  earlyMs?: number;
  now?: () => number;
}

/**
 * OAuth 2.0 client credentials: fetches a token, keeps it until shortly before it expires, and
 * fetches a new one when the API refuses it. Concurrent calls share one token request.
 */
export function oauthClientCredentials(cfg: ClientCredentials): Auth {
  const doFetch = cfg.fetch ?? fetch;
  const now = cfg.now ?? Date.now;
  let cached: { token: string; expiresAt: number } | null = null;
  let pending: Promise<string> | null = null;

  async function fetchToken(): Promise<string> {
    const form = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: cfg.clientId,
      client_secret: await resolve(cfg.clientSecret),
    });
    if (cfg.scope) form.set("scope", cfg.scope);
    const res = await doFetch(cfg.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: form.toString(),
    });
    if (!res.ok) throw new Error(`token request failed: ${res.status}`);
    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) throw new Error("token response has no access_token");
    const lifetimeMs = (data.expires_in ?? 3600) * 1000;
    cached = { token: data.access_token, expiresAt: now() + lifetimeMs - (cfg.earlyMs ?? 60_000) };
    return data.access_token;
  }

  return {
    refreshable: true,
    invalidate: () => { cached = null; },
    headers: async () => {
      if (cached && now() < cached.expiresAt) return { authorization: `Bearer ${cached.token}` };
      pending ??= fetchToken().finally(() => { pending = null; });
      return { authorization: `Bearer ${await pending}` };
    },
  };
}
