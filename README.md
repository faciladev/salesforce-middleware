# salesforce-middleware

Reliable message delivery between Salesforce and any REST API, built for Cloudflare Workers.
Every message is stored before it's acknowledged, delivered once per record in version order,
sent with an idempotency key that stays the same on every retry, retried with backoff when the
other side is busy, and sent to a dead-letter queue (with replay) when it can't be delivered.
Alerts fire on dead letters, lag, failure rate, and silence.

**Status: in progress.** The core, both destinations (any REST API, and Salesforce) and the
Cloudflare adapter, the admin API, the `ferry` CLI and alerts are built and tested. The Apex
sender and examples come next.
See [DESIGN.md](DESIGN.md) for the whole plan.

## Packages

| Package | What it is | Status |
| --- | --- | --- |
| `packages/core` | Ordering, idempotency, retries, dead letters, pause and suppress, alerts, and the field-map handler. No platform imports. | Done |
| `packages/destinations` | Where messages go. REST: any API, with idempotency keys, timeouts, and bearer, basic, API key, OAuth client credentials or signed requests. Salesforce: JWT login as an integration user, upserts on external ids only, a wrong-org guard, and a check for fields the integration user can't see. | Done |
| `packages/cloudflare` | The Worker: `POST /messages/{source}`, D1 storage, a Durable Object per record whose alarm runs the courier, and a cron sweep that restarts any record whose courier missed its wake-up. An admin API for health, dead letters, replay, pause, suppress and checks. Alerts (silence, lag, dead letters, failure rate) to a Slack-compatible webhook or your own notifier, and a daily check of every destination. Tested in the real Workers runtime, locally. | Done |
| `packages/cli` | `ferry`, the command line for the admin API. Plain JavaScript, no build step. | Done |

## Tests

```
npm install
npm test
```

## License

MIT
