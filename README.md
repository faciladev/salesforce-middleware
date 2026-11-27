# salesforce-middleware

[![tests](https://github.com/faciladev/salesforce-middleware/actions/workflows/test.yml/badge.svg)](https://github.com/faciladev/salesforce-middleware/actions/workflows/test.yml)

Reliable message delivery between Salesforce and any REST API, running on Cloudflare Workers.

Sending a change from one system to another sounds simple. In practice the other side is
sometimes busy, a reply gets lost and the change is sent twice, two edits arrive in the wrong
order, a message is broken, or the whole flow goes quiet and nobody notices. This middleware
handles each of those:

| What goes wrong | What it does |
| --- | --- |
| The other side is busy or unreachable | Retries after 30 s, 2 min, 8 min, 30 min, 2 h, with jitter, honouring `Retry-After` |
| A retry could create a duplicate | Sends the same `Idempotency-Key` on every attempt, and writes to Salesforce only by upsert on an external id |
| Edits arrive out of order | Delivers one record's messages one at a time, oldest version first, and skips a version older than one already delivered |
| A message can never be delivered | Sends it to the dead letters at once, with the reason, for a person to fix and replay |
| The middleware's own write comes back as a change | Recognises it and skips it |
| Everything goes quiet | Alerts on silence, lag, dead letters and failure rate |
| A data load would flood the destination | Pause delivery, or suppress a source for a time window |
| Settings point at the wrong Salesforce org | Refuses to write to any org but the configured one |
| A field is hidden from the integration user | A daily check names every mapped field the user can't see or write |

Every message is stored before the sender gets its answer, so nothing acknowledged is lost.
Logs carry ids, outcomes and reasons, never record values.

I built this from what a real two-way sync between Salesforce and a mobile app taught me: most
rows in the table above were a production incident or a near miss. It's a clean rewrite, with
no client code in it. [DESIGN.md](DESIGN.md) has the reasoning.

## How it works

```
 Salesforce ── Apex sender ──▶ POST /messages/salesforce ──▶ D1 (stored first) ──▶ 202
 Web app ──── signed POST ───▶ POST /messages/webapp ────┘          │
                                                                    ▼
                                         Courier: one Durable Object per record.
                                         Its alarm runs: suppressed? stale? echo?
                                         → handler → request with Idempotency-Key
                                         → delivered / retry later / dead letter
                                                                    │
                                    any REST API ◀──────────────────┴──────▶ Salesforce (upsert)

 Cron every 5 min: safety sweep, payload clean-up, alerts.   Daily: destination checks.
 Admin API + `ferry` CLI: health, dead letters, replay, pause, suppress, check.
```

A **route** says where one kind of message goes: a source, a type, a destination and a
**handler**. The built-in field-map handler is configuration only. A project with richer needs
(a field-by-field merge, matching people across systems) writes its own handler and keeps all
the delivery machinery.

```ts
{
  name: "donation-receipts",
  source: "salesforce", type: "Donation__c",
  destination: rest({ baseUrl: env.RECEIPTS_URL, auth: bearer(env.RECEIPTS_TOKEN) }),
  handler: fieldMap({ method: "PUT", path: "/receipts/{key}", fields: { amount: "Amount__c" }, required: ["amount"] }),
}
```

## Packages

| Package | What it is |
| --- | --- |
| [`packages/core`](packages/core) | The delivery logic: ordering, idempotency, retries, dead letters, pause and suppress, alerts, the field-map handler. No platform imports, so it runs on Cloudflare, in Node, or anywhere with `fetch` and Web Crypto. |
| [`packages/destinations`](packages/destinations) | Where messages go. **REST**: any API, with timeouts, a guard against paths leaving the base URL, and bearer, basic, API-key, OAuth client-credentials or signed-request auth. **Salesforce**: JWT bearer login as an integration user, upserts only, the wrong-org guard, failures hidden inside 200 responses, and the field check. |
| [`packages/cloudflare`](packages/cloudflare) | The Worker: ingress, D1 storage, the Durable Object courier, the cron sweep, alerts, daily checks and the admin API. |
| [`packages/cli`](packages/cli) | `ferry`, the command line for the admin API. Plain JavaScript, no build step. |
| [`salesforce`](salesforce) | The Apex sender: a bulk-safe dispatcher, a publisher that uses a Named Credential, and an error platform event. |
| [`examples/worker`](examples/worker) | A deployable Worker with two routes: Salesforce donations to a receipts API, and web-app sign-ups to Salesforce Contacts. |

## Running it

```
npm install
npm test              # 68 tests; the Worker ones run inside the local Workers runtime
npm run typecheck
```

To deploy the example (you need a Cloudflare account):

```
cd examples/worker
npx wrangler d1 create middleware            # paste the id into wrangler.toml
npm run migrate
npx wrangler secret put ADMIN_TOKEN          # and the other secrets listed in src/index.ts
npm run deploy
```

Then set up the Salesforce side with [salesforce/README.md](salesforce/README.md).

## Operating it

```
export FERRY_URL=https://salesforce-middleware.<you>.workers.dev FERRY_TOKEN=<ADMIN_TOKEN>
ferry health
ferry dead list
ferry dead show <message-id>
ferry dead replay <message-id> --note "mapped the missing field"
ferry pause --reason "data load"      # messages are kept, not delivered
ferry resume
ferry suppress --source salesforce --until 2026-12-01T18:00:00Z --reason "migration"
ferry check
```

Every action is recorded with who took it and why.

## Status

The TypeScript side is complete and tested, including the Worker in the local Workers runtime
and an end-to-end run under `wrangler dev`. Not done yet:

- **The Apex tests haven't been run.** They're written; they need a scratch or Developer
  Edition org.
- **No live Salesforce org has been used.** The Salesforce destination is tested against
  recorded responses and a real RSA-signed JWT, not a live org.
- **Not deployed to Cloudflare yet.** The example builds with `wrangler deploy --dry-run`.

Check the current Cloudflare limits (D1 size, Worker CPU time) and your org's API limits before
sizing anything real.

## License

MIT
