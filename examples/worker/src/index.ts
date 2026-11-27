/**
 * An example deployment with two routes:
 *
 *   1. Donations recorded in Salesforce become receipts in an external receipts API.
 *   2. Sign-ups from a web app become Contacts in Salesforce, upserted on the app's user id.
 *
 * Secrets (wrangler secret put …): ADMIN_TOKEN, SALESFORCE_SOURCE_TOKEN, WEBAPP_SIGNING_SECRET,
 * RECEIPTS_TOKEN, SF_PRIVATE_KEY, and optionally ALERT_WEBHOOK_URL.
 * Plain settings are in wrangler.toml under [vars].
 */
import { fieldMap } from "@salesforce-middleware/core";
import { bearer, rest, salesforce } from "@salesforce-middleware/destinations";
import { createMiddleware, type MiddlewareEnv } from "@salesforce-middleware/cloudflare";

interface Env extends MiddlewareEnv {
  SALESFORCE_SOURCE_TOKEN: string;
  WEBAPP_SIGNING_SECRET: string;
  RECEIPTS_URL: string;
  RECEIPTS_TOKEN: string;
  SF_LOGIN_URL: string;
  SF_CLIENT_ID: string;
  SF_USERNAME: string;
  SF_PRIVATE_KEY: string;
  SF_ORG_ID: string;
}

const mw = createMiddleware<Env>({
  routes: (env) => [
    {
      name: "donation-receipts",
      source: "salesforce",
      type: "Donation__c",
      destination: rest({ baseUrl: env.RECEIPTS_URL, auth: bearer(env.RECEIPTS_TOKEN), healthPath: "/health" }),
      handler: fieldMap({
        method: "PUT",
        path: "/receipts/{key}",
        fields: { amount: "Amount__c", donor_email: "Donor_Email__c", given_on: "Date__c" },
        required: ["amount"],
      }),
    },
    {
      name: "signups",
      source: "webapp",
      type: "signup",
      destination: salesforce({
        loginUrl: env.SF_LOGIN_URL,
        clientId: env.SF_CLIENT_ID,
        username: env.SF_USERNAME,
        privateKey: env.SF_PRIVATE_KEY,
        orgId: env.SF_ORG_ID,
      }),
      // A sign-up that can't be written holds that person's later changes until someone looks.
      onDead: "hold",
      handler: fieldMap({
        object: "Contact",
        externalId: "App_User_Id__c",
        fields: { FirstName: "first_name", LastName: "last_name", Email: "email" },
        required: ["LastName"],
        // Salesforce will report this write back as a change; recognise it as our own.
        receiptFor: { source: "salesforce" },
      }),
    },
  ],
  sources: (env) => ({
    salesforce: { token: env.SALESFORCE_SOURCE_TOKEN },
    webapp: { hmac: env.WEBAPP_SIGNING_SECRET },
  }),
  alerts: () => ({ expectedEvery: { salesforce: 15 * 60_000 } }),
});

export default mw.handler;
export const Courier = mw.Courier;
