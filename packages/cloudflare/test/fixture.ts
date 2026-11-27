/** The Worker the tests run: one REST route and one Salesforce-style source using a token. */
import { fieldMap } from "@salesforce-middleware/core";
import { rest } from "@salesforce-middleware/destinations";
import { createMiddleware } from "../src/index.js";

export const mw = createMiddleware({
  routes: () => [{
    name: "receipts", source: "salesforce", type: "Donation__c",
    destination: rest({ baseUrl: "https://receipts.example" }),
    handler: fieldMap({ method: "PUT", path: "/receipts/{key}", fields: { amount: "Amount__c" } }),
  }],
  sources: () => ({ salesforce: { token: "tok-123" } }),
  log: () => {},
});

export default mw.handler;
export const Courier = mw.Courier;
