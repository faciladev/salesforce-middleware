# salesforce-middleware: design

A small service that sits between Salesforce and an external REST API and delivers messages
between them reliably: every message is stored before it's acknowledged, retried when the
other side is busy, never applied twice, never applied out of order, and never lost
quietly. It's written in TypeScript and runs on Cloudflare Workers. The core has no
Cloudflare dependency, so it can also run inside an ordinary Node service.

## Why

It comes from running a real two-way sync between Salesforce and a mobile app. Most of that
sync's problems had nothing to do with the data itself. They were delivery problems, and they
are the same in every integration:

| What happened | What the middleware does about it |
| --- | --- |
| The sync's own writes came back as new changes and had to be filtered out by hand | Remembers what it delivered, and drops messages that only echo its own writes |
| Two edits a moment apart arrived in reverse order | Delivers one message at a time per record, and skips a message older than one already delivered |
| A request that timed out was sent again and made a second record | Sends the same idempotency key on every attempt, and only upserts on an external id in Salesforce |
| Errors from a Salesforce callout went to a debug log nobody read | Every failure ends as a retry or a dead letter, with the reason, and both are visible |
| One callout per record in a trigger failed on bulk updates | Ships a bulk-safe Apex sender: one queued job per transaction |
| The receiving endpoint trusted an API key that the app's clients also held | Every sender signs its requests with its own secret and a timestamp |
| A data migration would have sent thousands of edits downstream | A pause switch, and a suppress window for bulk loads |
| A sandbox's settings pointed at production | Refuses to deliver when the Salesforce org it reaches isn't the one configured |
| A mapped field was hidden from the integration user, and looked like a missing field | A `check` command that verifies every mapped field is visible and writable before anything runs |
| A sync that stopped sending produced no errors at all | Alerts on silence: no messages for longer than normal |

## The idea in one picture

```
   Salesforce                Cloudflare                                     External API
   ──────────                ──────────                                     ────────────
   Apex sender ──signed──▶  Ingress Worker ──▶ D1: messages (stored first)
                            returns 202            │
                                                   ▼
                                     Courier (a Durable Object per record key)
                                     one message at a time, in order:
                                     stale? → echo? → handler → deliver
                                          │            │             │
                                          │            │   ┌─────────┴──────────┐
                                          │            │   │ ok        → done    │──▶ POST/PATCH with
                                          │            │   │ temporary → retry   │    Idempotency-Key
                                          │            │   │ permanent → dead    │
                                          │            │   └────────────────────┘
                                          ▼            ▼
                                   D1: outcomes · dead letters · versions · receipts
                                          ▲
   Cron Trigger every 5 min ─────────────┘  alerts: silence, lag, dead letters ──▶ Slack / email

   External API ──signed──▶ the same path, with Salesforce as the destination (upsert on an external id)
```

## Concepts

- **Message:** one change from a source, about one record:
  `{source, type, key, version, payload}`. `key` identifies the record (for example a
  Salesforce id or an external id). `version` is when the change was made at the source (for
  Salesforce, the record's `SystemModstamp`).
- **Message id:** `source:type:key:version`. It's unique, so a message received twice is
  stored once. It's also the `Idempotency-Key` sent to the destination, the same on every
  attempt.
- **Route:** where a message type goes and how. Each route has a destination and a handler.
- **Handler (the instruction card):** a function that turns a message into one or more
  operations on the destination. The middleware doesn't know what the data means; the handler
  does. Simple routes use the built-in field-map handler, configured in JSON. Anything more
  complex, such as a two-way merge, is a handler written for that project.
- **Destination:** something messages are delivered to: a generic REST API or Salesforce.
- **Outcome:** what happened to one message: `DELIVERED`, `UNCHANGED`, `SKIPPED_STALE`,
  `SKIPPED_ECHO`, `SUPPRESSED`, `RETRYING`, `DEAD`.

## How a message moves

1. **Ingress.** `POST /messages/{source}` with a batch of messages. The Worker checks the
   sender: either an HMAC-SHA256 signature over the timestamp and the body, refusing anything
   older than five minutes, or a static `x-source-token` for senders that can attach a stored
   secret but can't compute a signature with it (a Salesforce Named Credential). It inserts the messages into D1 with
   `INSERT … ON CONFLICT DO NOTHING` on the message id, so a duplicate is dropped there. Then
   it hands each new message to the courier for its key, and only then returns `202`.
2. **The courier.** One Durable Object per `source:type:key`. A Durable Object runs one thing
   at a time and keeps its own storage, which is exactly a courier for one record. It keeps the
   pending message ids for its key in order of version, and works on the oldest.
3. **Stale check.** If the message's version is older than the last version delivered for this
   key, the outcome is `SKIPPED_STALE`. An equal version is delivered again, which is safe
   because of the idempotency key.
4. **Echo check.** If the payload matches a receipt of something the middleware itself wrote to
   the source (same key, same field values), the outcome is `SKIPPED_ECHO`. On the Salesforce
   side, the Apex sender also skips changes made by the integration user, as a cheap first filter.
5. **Handler.** The route's handler returns the operations to perform, or nothing (`UNCHANGED`).
6. **Deliver.** Each operation is sent with `Idempotency-Key: <message id>`. Salesforce
   operations are upserts on an external id. An operation with no external id is refused, never
   turned into a plain insert, because a retried insert is a duplicate.
7. **Classify the result:**

| Result | Examples | What happens |
| --- | --- | --- |
| Success | 2xx | `DELIVERED`. The key's last version and a receipt are saved. |
| Temporary | Network error, timeout, 429, 5xx, Salesforce `UNABLE_TO_LOCK_ROW`, `REQUEST_LIMIT_EXCEEDED`, an expired session | `RETRYING`. The courier sets a Durable Object alarm: 30 s, 2 min, 8 min, 30 min, 2 h, with jitter, up to `maxAttempts` (default 8). Later messages for the key wait. |
| Permanent | Other 4xx, Salesforce `REQUIRED_FIELD_MISSING`, `FIELD_CUSTOM_VALIDATION_EXCEPTION`, `INVALID_FIELD`, `DUPLICATE_VALUE` | `DEAD` at once, with the error saved |
| Out of attempts | A temporary error that never cleared | `DEAD` |

A `Retry-After` header from the destination overrides the backoff. Each route can override the
classification, for an API whose error codes don't follow the usual rules.

8. **After a dead letter.** By default the courier moves on to the key's next message
   (`onDead: "continue"`). That's right when each message carries the whole record, because the
   next one supersedes it. A route whose messages depend on each other sets `onDead: "hold"`,
   and the key stops until someone replays or discards the dead letter.

## Storage (D1)

| Table | Holds |
| --- | --- |
| `messages` | Every message: id, source, type, key, version, payload, received time, status |
| `attempts` | One row per delivery attempt: message id, number, time, result, status code, error, duration |
| `dead_letters` | Message id, reason, error, time, and who replayed or discarded it, when |
| `versions` | Per key: the last version delivered |
| `receipts` | Per key: a hash of what the middleware last wrote to the source side, for the echo check |
| `controls` | Pause and suppress settings, with who set them, why, and until when |

Payloads are personal data more often than not. They're deleted after `retainPayloadDays`
(default 14) once a message is delivered; the outcome rows stay. Dead letters keep their
payloads until they're replayed or discarded.

## Watching it

- **Logs.** One JSON line per outcome, through Workers Logs: message id, route, key, outcome,
  attempt, status, duration, error. Payload values are never logged. Field names are, when a
  handler reports them.
- **Health.** `GET /admin/health` returns: messages pending, the age of the oldest one, dead
  letters, retries in progress, and per source the time of the last message.
- **Alerts.** A Cron Trigger runs every five minutes and checks four rules. Alerts go to a
  Slack-compatible webhook (`ALERT_WEBHOOK_URL`), or to any `notify` function given in the
  options, such as one that calls an email API. If sending fails, the same alerts go out on the
  next run:

| Rule | Fires when |
| --- | --- |
| Silence | A source has sent nothing for longer than its `expectedEvery` × 3 (set per source) |
| Lag | The oldest pending message is older than `maxLag` (default 15 min) |
| Dead letters | Any dead letter is waiting for a person (repeats hourly until none are left) |
| Failure rate | More than `maxFailureRate` of attempts in the last hour failed |

An alert repeats at most once an hour while its condition lasts, and sends a "resolved" message
when it ends.

## Operating it

An admin API, protected by a separate token, and a small CLI (`ferry`) that calls it:

```
ferry health
ferry dead list [--route R]
ferry dead show <message-id>
ferry dead replay <message-id> | --all --route R
ferry dead discard <message-id> --reason "…"
ferry pause [--route R] --reason "…"        # messages are stored, not delivered
ferry resume [--route R]
ferry suppress --source salesforce --until 2026-12-01T18:00Z --reason "data load"
ferry check                                   # see below
```

A replay goes through the same stale and echo checks, so replaying an old message is safe.
Pausing, suppressing, replaying and discarding are all recorded with who did them and why.

`ferry check` runs before a deploy and from the Cron Trigger once a day:
- each Salesforce destination's org id matches the configured one;
- the integration user can see and edit every field the field-map handlers use, read from the
  object's describe *as that user*;
- every external id used for upserts is marked as an external id;
- each REST destination answers its configured health URL.

## Salesforce

**As a destination.** Authentication uses the OAuth 2.0 JWT bearer flow with a dedicated
integration user. The Worker signs the JWT with Web Crypto (RS256), and the access token is
cached until it expires. Writes go through the REST API: `PATCH
/sobjects/{Object}/{ExternalIdField}/{value}` for a single upsert, and the composite API for a
parent and its children in one request.

**As a source.** The repo includes a small Apex package:
- One trigger per object calls `MiddlewareDispatcher.dispatch(records)`. It skips changes made
  by the integration user, and everything while the `Middleware_Settings__mdt` switch is off.
- It enqueues one `Queueable` job per transaction, in chunks of 200 records, never one callout
  per record.
- The job posts through a Named Credential, which adds the `x-source-token` header from an
  External Credential, so the secret never sits in code or metadata. Each message carries the
  record's key, its `SystemModstamp` as the version, and the fields the routes need.
- If the callout fails, the job publishes a `Middleware_Error__e` platform event with the ids
  and the error. A Flow or subscriber can turn that into an alert. Nothing goes only to a debug
  log.

## Code layout

```
packages/
  core/                 no platform imports; runs anywhere with fetch and Web Crypto
    message.ts          types, message ids
    signature.ts        HMAC signing and checking
    ordering.ts         version comparison and the stale check
    classify.ts         success / temporary / permanent, per destination
    backoff.ts          retry schedule with jitter, Retry-After
    deliver.ts          one attempt: stale → echo → handler → destination → outcome
    alerts.ts           the four rules, as pure functions over counts
    ports.ts            interfaces: Store, Destination, Handler, Alerter, Clock
    handlers/fieldmap.ts  the built-in JSON field-map handler
  destinations/
    rest.ts             any REST API, with Idempotency-Key
    salesforce.ts       JWT auth, describe, upsert, composite
  cloudflare/           the Cloudflare adapter
    ingress.ts          the Worker: /messages, /admin
    courier.ts          the Durable Object: per-key order, alarms for retries
    store-d1.ts         Store on D1
    cron.ts             alerts, daily check, payload clean-up
    wrangler.toml
  cli/                  ferry
salesforce/             the Apex sender, with its tests
examples/               two routes, end to end
```

Another runtime only needs a Store and something that runs one courier per key. A Node
version with Postgres (`SELECT … FOR UPDATE SKIP LOCKED` per key) can be added later without
touching `core`.

## Example routes

```ts
// Salesforce donations → a receipts API
route({
  source: "salesforce", type: "Donation__c",
  destination: rest({ baseUrl: env.RECEIPTS_URL, auth: bearer(env.RECEIPTS_TOKEN) }),
  handler: fieldMap({
    method: "PUT", path: "/receipts/{Id}",
    fields: { amount: "Amount__c", donor_email: "Donor_Email__c", given_on: "Date__c" },
  }),
})

// Sign-ups from a web app → Salesforce, upserted on the app's id
route({
  source: "webapp", type: "signup",
  destination: salesforce({ orgId: env.SF_ORG_ID, auth: jwt(env.SF_JWT) }),
  handler: fieldMap({
    object: "Contact", externalId: "App_User_Id__c", key: "user_id",
    fields: { FirstName: "first_name", LastName: "last_name", Email: "email" },
  }),
})
```

A project with richer needs (a field-by-field merge with conflict rules, matching people
across systems) writes its own handler against the `Handler` interface. The delivery machinery
stays the same.

## Testing

- **Core:** Vitest with an in-memory store, a fake clock, and fake destinations that can be told
  to time out, answer 503, or answer 400. Each situation from the explainer is a test:
  - a normal delivery;
  - two 503s then a success, with the right waits between them;
  - the reply lost after the destination saved the record: one record, same idempotency key on
    both attempts;
  - two versions delivered in reverse order: the older one skipped;
  - a 400: dead letter at once, then a replay after a fix;
  - silence: an alert after `expectedEvery` × 3, and a "resolved" message after it ends;
  - pause: stored, not delivered, then delivered in order after resume.
- **Cloudflare adapter:** `@cloudflare/vitest-pool-workers` runs the Worker, the Durable Object
  and D1 locally, including alarms.
- **Salesforce destination:** against a recorded set of real REST responses, including the
  error bodies.
- **Apex:** a bulk test that updates 250 records in one transaction and expects one queued job,
  and a test that the integration user's changes are skipped.

## Not in v1

- Change Data Capture through the Pub/Sub API as a Salesforce source. It needs a long-running
  gRPC subscriber, which Workers don't run.
- Messages without a key (pure events with no record). They'd go through Cloudflare Queues,
  which don't keep order. That's fine for keyless messages, and an easy addition later.
- A web UI. The CLI and the health endpoint cover operations.
- The two-way merge from the original sync. It's a handler for a specific project, not part of
  the middleware.

## Build order

1. `core`: messages, signatures, ordering, classification, backoff, `deliver`, with the
   in-memory store and tests for each situation.
2. REST destination and the field-map handler.
3. The Cloudflare adapter: ingress, courier with alarms, D1 store. Local tests.
4. Dead letters, replay, pause and suppress, the admin API and `ferry`.
5. Alerts and the Cron Trigger.
6. Salesforce destination, and `ferry check`.
7. The Apex sender package and its tests.
8. Examples and the README.

Check the current Cloudflare limits (D1 database size, Durable Object and Worker CPU time) and
your org's Salesforce API limits before sizing anything real.
