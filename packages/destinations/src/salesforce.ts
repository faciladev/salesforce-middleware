/**
 * Salesforce as a destination, through the REST API.
 *
 * - Logs in with the OAuth 2.0 JWT bearer flow as a dedicated integration user: no password is
 *   stored, and every write is visibly the integration's. The JWT is signed with Web Crypto.
 * - Refuses to write when the org it logged into isn't the one configured, so a sandbox whose
 *   settings point at production can't write there.
 * - Writes by upsert on an external id. A plain insert (`POST /sobjects/{Object}`) is refused
 *   unless `allowCreate` is set, because a retried insert is a duplicate.
 * - Reads the per-record results of the composite and collections APIs, which answer 200 even
 *   when records inside the request failed.
 * - `check` describes each object as the integration user and reports every mapped field the
 *   user can't see or can't write. A field hidden by field-level security is simply absent from
 *   a describe, with no error, so this is the only way to notice it before messages fail.
 */
import {
  salesforceErrorCodes, SALESFORCE_TEMPORARY,
  type Classification, type Destination, type Operation, type SendResult,
} from "@salesforce-middleware/core";
import type { Secret } from "./auth.js";

export const DEFAULT_API_VERSION = "v62.0";

export interface SalesforceConfig {
  /** `https://login.salesforce.com`, `https://test.salesforce.com`, or the org's My Domain. */
  loginUrl: string;
  /** The connected app's consumer key. */
  clientId: string;
  /** The integration user's username. */
  username: string;
  /** The private key matching the certificate on the connected app, PKCS#8 PEM. */
  privateKey: Secret;
  /** The org this destination may write to. Writes to any other org are refused. */
  orgId: string;
  apiVersion?: string;
  /** Allow `POST /sobjects/{Object}` inserts. Off by default: use upserts on an external id. */
  allowCreate?: boolean;
  /** How long to reuse an access token. Salesforce's own timeout is set per org. Default 30 min. */
  tokenTtlMs?: number;
  /** What `check` verifies: per object, the fields written and the external id used. */
  expect?: Record<string, { fields: string[]; externalId?: string }>;
  name?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  now?: () => number;
}

interface Session { accessToken: string; instanceUrl: string; orgId: string; userId: string; expiresAt: number }

export class SalesforceDestination implements Destination {
  readonly name: string;
  private readonly version: string;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private session: Session | null = null;
  private pending: Promise<Session> | null = null;

  constructor(private readonly cfg: SalesforceConfig) {
    this.name = cfg.name ?? `salesforce ${cfg.orgId.slice(0, 15)}`;
    this.version = cfg.apiVersion ?? DEFAULT_API_VERSION;
    if (!/^v\d+\.\d$/.test(this.version)) throw new Error(`apiVersion looks like "v62.0", not "${this.version}"`);
    this.fetcher = cfg.fetch ?? ((input, init) => fetch(input, init));
    this.now = cfg.now ?? Date.now;
  }

  async send(op: Operation): Promise<SendResult> {
    if (!op.path.startsWith("/") || op.path.includes("..")) return refused(`bad path: ${op.path}`);
    if (op.method === "POST" && /^\/sobjects\/[^/]+\/?$/.test(op.path) && !this.cfg.allowCreate) {
      return refused("plain inserts aren't allowed; upsert on an external id (PATCH /sobjects/{Object}/{Field}/{value})");
    }
    let session: Session;
    try {
      session = await this.login();
    } catch (err) {
      if (err instanceof WrongOrg) return refused(err.message);
      return { kind: "network", error: `login failed: ${(err as Error).message}` };
    }

    const url = `${session.instanceUrl}/services/data/${this.version}${op.path}`;
    const body = op.body === undefined ? undefined : JSON.stringify(op.body);
    const controller = new AbortController();
    const timeoutMs = this.cfg.timeoutMs ?? 30_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetcher(url, {
        method: op.method,
        headers: {
          authorization: `Bearer ${session.accessToken}`,
          accept: "application/json",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...op.headers,
        },
        body,
        signal: controller.signal,
      });
      const text = await res.text();
      if (res.status === 401) this.session = null;
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
      return { kind: "response", status: res.status, headers, body: text };
    } catch (err) {
      if (controller.signal.aborted) return { kind: "timeout", error: `no response within ${timeoutMs} ms` };
      return { kind: "network", error: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timer);
    }
  }

  classify = (result: SendResult): Classification | undefined => {
    if (result.kind !== "response") return undefined;
    if (result.status === 401) return { outcome: "temporary", reason: "401: the session expired; logging in again" };
    if (result.status === 300) return { outcome: "permanent", reason: "300: more than one record has this external id" };
    if (result.status === 200 || result.status === 201) return partialFailure(result.body);
    return undefined;
  };

  /** Logs in, or reuses the current session. Concurrent callers share one login. */
  async login(): Promise<Session> {
    if (this.session && this.now() < this.session.expiresAt) return this.session;
    this.pending ??= this.jwtLogin().finally(() => { this.pending = null; });
    this.session = await this.pending;
    return this.session;
  }

  private async jwtLogin(): Promise<Session> {
    const loginUrl = this.cfg.loginUrl.replace(/\/$/, "");
    const assertion = await signJwt(
      { iss: this.cfg.clientId, sub: this.cfg.username, aud: loginUrl, exp: Math.floor(this.now() / 1000) + 180 },
      typeof this.cfg.privateKey === "function" ? await this.cfg.privateKey() : this.cfg.privateKey,
    );
    const res = await this.fetcher(`${loginUrl}/services/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, string>;
    if (!res.ok || !data.access_token || !data.instance_url || !data.id) {
      throw new Error(`${res.status} ${data.error ?? ""} ${data.error_description ?? ""}`.trim());
    }
    // `id` is https://login.salesforce.com/id/<orgId>/<userId>
    const [orgId = "", userId = ""] = new URL(data.id).pathname.split("/").slice(-2);
    if (orgId.slice(0, 15) !== this.cfg.orgId.slice(0, 15)) {
      throw new WrongOrg(`logged in to org ${orgId}, but this destination is for ${this.cfg.orgId}; nothing was written`);
    }
    return {
      accessToken: data.access_token, instanceUrl: data.instance_url.replace(/\/$/, ""),
      orgId, userId, expiresAt: this.now() + (this.cfg.tokenTtlMs ?? 30 * 60_000),
    };
  }

  /** Adds fields for `check` to verify on an object. The Worker calls this for each field-map route. */
  expectFields(object: string, fields: string[], externalId?: string): void {
    this.cfg.expect ??= {};
    const current = this.cfg.expect[object] ?? { fields: [] };
    current.fields = [...new Set([...current.fields, ...fields])];
    if (externalId) current.externalId = externalId;
    this.cfg.expect[object] = current;
  }

  check = async (): Promise<{ ok: boolean; detail: string }> => {
    const problems: string[] = [];
    let session: Session;
    try {
      session = await this.login();
    } catch (err) {
      return { ok: false, detail: `${this.name}: ${(err as Error).message}` };
    }
    for (const [object, want] of Object.entries(this.cfg.expect ?? {})) {
      const r = await this.send({ method: "GET", path: `/sobjects/${object}/describe` });
      if (r.kind !== "response" || r.status !== 200) {
        problems.push(`${object}: can't describe it (${r.kind === "response" ? r.status : r.error}); the object may not exist or the user can't read it`);
        continue;
      }
      const fields = new Map(
        ((JSON.parse(r.body) as { fields?: DescribeField[] }).fields ?? []).map((f) => [f.name.toLowerCase(), f]),
      );
      for (const name of new Set([...want.fields, ...(want.externalId ? [want.externalId] : [])])) {
        const f = fields.get(name.toLowerCase());
        if (!f) problems.push(`${object}.${name}: not visible to the integration user (field-level security), or doesn't exist`);
        else if (f.name !== name) problems.push(`${object}.${name}: the org spells it ${f.name}`);
        else if (!f.updateable && !f.createable && name !== want.externalId) problems.push(`${object}.${name}: the integration user can read it but not write it`);
      }
      if (want.externalId) {
        const f = fields.get(want.externalId.toLowerCase());
        if (f && !f.externalId) problems.push(`${object}.${want.externalId}: isn't marked as an external id, so upserts on it will fail`);
      }
    }
    const scope = Object.keys(this.cfg.expect ?? {}).length;
    return problems.length
      ? { ok: false, detail: `${this.name}:\n  ${problems.join("\n  ")}` }
      : { ok: true, detail: `${this.name}: org ${session.orgId} as user ${session.userId}; ${scope} object(s) checked` };
  };
}

export function salesforce(cfg: SalesforceConfig): SalesforceDestination {
  return new SalesforceDestination(cfg);
}

interface DescribeField { name: string; updateable: boolean; createable: boolean; externalId: boolean }

class WrongOrg extends Error {}

function refused(why: string): SendResult {
  return { kind: "response", status: 400, headers: {}, body: JSON.stringify([{ errorCode: "MIDDLEWARE_REFUSED", message: why }]) };
}

/**
 * Composite (`compositeResponse`) and sObject collections (an array of `{success, errors}`)
 * answer 200 even when some records failed. Classify by the failed records' error codes.
 */
function partialFailure(body: string): Classification | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return undefined; }

  const codes: string[] = [];
  let failed = 0;
  const composite = (parsed as { compositeResponse?: { httpStatusCode: number; body: unknown }[] })?.compositeResponse;
  if (Array.isArray(composite)) {
    for (const item of composite) {
      if (item.httpStatusCode >= 300) {
        failed++;
        codes.push(...salesforceErrorCodes(JSON.stringify(item.body)));
      }
    }
  } else if (Array.isArray(parsed) && parsed.every((r) => r && typeof r === "object" && "success" in r)) {
    for (const r of parsed as { success: boolean; errors?: { statusCode?: string }[] }[]) {
      if (!r.success) {
        failed++;
        codes.push(...(r.errors ?? []).map((e) => e.statusCode ?? "UNKNOWN"));
      }
    }
  } else {
    return undefined;
  }
  if (!failed) return undefined;
  // In an all-or-none request, the records that didn't fail report ALL_OR_NONE_OPERATION_ROLLED_BACK.
  const real = [...new Set(codes.filter((c) => c !== "ALL_OR_NONE_OPERATION_ROLLED_BACK" && c !== "PROCESSING_HALTED"))];
  const reason = `${failed} record(s) failed inside a 200 response: ${real.join(", ") || "no error code"}`;
  const temporary = real.length > 0 && real.every((c) => SALESFORCE_TEMPORARY.has(c));
  return { outcome: temporary ? "temporary" : "permanent", reason };
}

// ---------------------------------------------------------------- JWT

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const encodeJson = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));

/** An RS256 JWT, signed with a PKCS#8 PEM private key through Web Crypto. */
export async function signJwt(claims: Record<string, unknown>, pem: string): Promise<string> {
  const der = pemToDer(pem);
  const key = await crypto.subtle.importKey(
    "pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"],
  );
  const input = `${encodeJson({ alg: "RS256", typ: "JWT" })}.${encodeJson(claims)}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(input));
  return `${input}.${b64url(new Uint8Array(sig))}`;
}

function pemToDer(pem: string): ArrayBuffer {
  if (pem.includes("BEGIN RSA PRIVATE KEY")) {
    throw new Error("the private key is PKCS#1; convert it with `openssl pkcs8 -topk8 -nocrypt -in key.pem`");
  }
  const b64 = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, "");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}
