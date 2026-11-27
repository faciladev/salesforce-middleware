# The Salesforce sender

A small Apex package that sends record changes from Salesforce to the middleware.

| Piece | What it does |
| --- | --- |
| `MiddlewareDispatcher` | Called from a trigger. Skips the integration user's own changes, builds one message per record (key, `SystemModstamp` as the version, chosen fields as the payload) and enqueues **one** Queueable job per transaction. |
| `MiddlewarePublisher` | The Queueable. Posts the messages in batches of 200 through a Named Credential. Any refusal or callout failure is published as a `Middleware_Error__e` event. |
| `Middleware_Settings__mdt` | The switch (`Enabled__c`, off by default), the integration username, the Named Credential's name, and the source name. |
| `Middleware_Error__e` | A platform event for every failure, with the record keys and the reason. Subscribe to it with a Flow to alert someone. |

**Tested?** The Apex tests are written but haven't been run yet: they need an org. Run them in a
scratch org or a Developer Edition org before relying on this:

```
sf project deploy start --source-dir force-app --target-org my-dev-org --test-level RunSpecifiedTests \
  --tests MiddlewareDispatcherTest --tests MiddlewarePublisherTest
```

## Setting it up

1. **Deploy** `force-app` (the classes, the settings type with its `Default` record, the event).
2. **The integration user.** Create a dedicated user for the middleware's writes into Salesforce,
   and put its username in `Middleware_Settings__mdt.Default.Integration_Username__c`. If that
   user doesn't exist in an org (a sandbox's username suffix, for example), the sender sends
   nothing and publishes an error event saying so.
3. **The secret.** On the middleware, set a source token:
   `wrangler secret put SALESFORCE_SOURCE_TOKEN`. In Salesforce, create an **External
   Credential** (authentication protocol *Custom*) with a principal holding a parameter named
   `Token` set to the same value.
4. **The Named Credential.** Create one called `Middleware`, with URL = the Worker's address
   (`https://salesforce-middleware.<you>.workers.dev`), using that External Credential, and a
   custom header `x-source-token` with the value `{!$Credential.Middleware.Token}` (use your
   External Credential's API name).
5. **Access.** Give users access to the External Credential's principal through a permission
   set. The callout runs as whoever changed the record, so everyone who edits the objects
   being sent needs it.
6. **Triggers.** One per object, like [`examples/ContactMiddleware.trigger`](examples/ContactMiddleware.trigger).
   List every field the middleware's routes map from.
7. **Switch it on**: check `Enabled__c` on the `Default` settings record.

On the middleware side, the source is:

```ts
sources: (env) => ({ salesforce: { token: env.SALESFORCE_SOURCE_TOKEN } }),
```

## Why a token and not a signature

The middleware accepts either. A signature (HMAC over each request) is stronger, but computing
one in Apex needs the secret in Apex-readable storage. A token in a Named Credential header
keeps the secret out of code and out of metadata, where admins and deployments can't read it.
A captured request replayed later does nothing, because the middleware drops messages it has
already stored.
