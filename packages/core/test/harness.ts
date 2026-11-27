import {
  MemoryStore, receive, runCourier, sign, fieldMap,
  type Destination, type Operation, type Route, type SendResult, type IncomingMessage,
} from "../src/index.js";

export const SECRET = "test-secret";

export class FakeClock {
  constructor(public t = Date.parse("2026-11-26T10:00:00Z")) {}
  now = () => this.t;
  advance(ms: number) { this.t += ms; }
}

export type Reply = SendResult | ((op: Operation, idempotencyKey: string) => SendResult);

/** A destination that answers from a script, then 200s, and remembers every request. */
export class FakeDestination implements Destination {
  name = "fake";
  calls: { op: Operation; idempotencyKey: string }[] = [];
  /** Idempotency keys it has already acted on, like a real API that honours them. */
  seen = new Map<string, SendResult>();
  created: string[] = [];
  constructor(public script: Reply[] = []) {}
  async send(op: Operation, ctx: { idempotencyKey: string }): Promise<SendResult> {
    this.calls.push({ op, idempotencyKey: ctx.idempotencyKey });
    const next = this.script.shift();
    if (next) return typeof next === "function" ? next(op, ctx.idempotencyKey) : next;
    const previous = this.seen.get(ctx.idempotencyKey);
    if (previous) return previous;
    this.created.push(ctx.idempotencyKey);
    const ok = ok200();
    this.seen.set(ctx.idempotencyKey, ok);
    return ok;
  }
}

export const ok200 = (): SendResult => ({ kind: "response", status: 200, headers: {}, body: "{}" });
export const status = (code: number, body = "", headers: Record<string, string> = {}): SendResult =>
  ({ kind: "response", status: code, headers, body });

export function setup(opts: { routes?: (dest: FakeDestination) => Route[]; script?: Reply[] } = {}) {
  const store = new MemoryStore();
  const clock = new FakeClock();
  const dest = new FakeDestination(opts.script);
  const logs: Record<string, unknown>[] = [];
  const routes = opts.routes?.(dest) ?? [{
    name: "contacts", source: "salesforce", type: "Contact", destination: dest,
    handler: fieldMap({ method: "PUT", path: "/contacts/{key}", fields: { phone: "Phone" } }),
  }];
  const lookup = (source: string, type: string) => routes.find((r) => r.source === source && r.type === type);
  const deps = { store, clock, routes: lookup, random: () => 0.5, log: (e: Record<string, unknown>) => logs.push(e) };

  async function send(messages: IncomingMessage[], source = "salesforce") {
    const body = JSON.stringify({ messages });
    return receive(source, body, { signature: await sign(SECRET, body, clock.now()) }, {
      ...deps, auth: (s) => (s === source ? { hmac: SECRET } : undefined),
    });
  }
  const run = (key: string) => runCourier(key, deps);
  const statusOf = async (id: string) => (await store.getMessage(id))?.status;
  return { store, clock, dest, logs, deps, send, run, statusOf };
}
