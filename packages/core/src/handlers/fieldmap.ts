/**
 * The built-in handler: map payload fields to a request body, from configuration alone.
 *
 * Two shapes:
 *
 *   REST:       { method: "PUT", path: "/receipts/{Id}", fields: { amount: "Amount__c" } }
 *   Salesforce: { object: "Contact", externalId: "App_User_Id__c", key: "user_id",
 *                 fields: { FirstName: "first_name", Email: "email" } }
 *
 * `fields` maps destination names to payload paths (dots for nesting: "address.city"). A path
 * missing from the payload is left out of the body, so the destination keeps its value; a null
 * is sent as null, which clears it. Fields listed in `required` must have a value, or the
 * message is a dead letter, because no number of retries will fill them in.
 *
 * The Salesforce shape upserts on an external id: PATCH /sobjects/{object}/{externalId}/{value}.
 * It never inserts without one, since a retried insert is how duplicates are made.
 */
import type { Message } from "../message.js";
import { PermanentHandlerError, type Handler, type HttpMethod, type Operation } from "../ports.js";

interface Common {
  fields: Record<string, string>;
  required?: string[];
}

export interface RestFieldMap extends Common {
  method: HttpMethod;
  /** `{name}` is replaced by that payload path's value, `{key}` by the message key. */
  path: string;
}

export interface SalesforceFieldMap extends Common {
  object: string;
  externalId: string;
  /** Payload path holding the external id value. Defaults to the message key. */
  key?: string;
  /**
   * When Salesforce also sends this object's changes to the middleware, record what was
   * written, so the change it reports back is recognised as an echo. Its messages must use
   * the external id as their key.
   */
  receiptFor?: { source: string; type?: string };
}

/** A field-map handler carries its configuration, so tools can see which fields it writes. */
export type FieldMapHandler = Handler & { fieldMap: RestFieldMap | SalesforceFieldMap };

export function fieldMap(config: RestFieldMap | SalesforceFieldMap): FieldMapHandler {
  const handler: Handler = (message: Message) => {
    const payload = asObject(message.payload);
    const body: Record<string, unknown> = {};
    for (const [target, path] of Object.entries(config.fields)) {
      const value = read(payload, path);
      if (value !== undefined) body[target] = value;
    }
    for (const name of config.required ?? []) {
      if (isBlank(body[name])) {
        throw new PermanentHandlerError(`"${name}" is required, but ${config.fields[name] ?? name} is empty in the message`);
      }
    }

    if ("object" in config) {
      const raw = config.key ? read(payload, config.key) : message.key;
      if (isBlank(raw)) throw new PermanentHandlerError(`no value for the external id ${config.externalId}`);
      const id = String(raw);
      const op: Operation = {
        method: "PATCH",
        path: `/sobjects/${config.object}/${config.externalId}/${encodeURIComponent(id)}`,
        body,
      };
      if (config.receiptFor) {
        op.receipt = { source: config.receiptFor.source, type: config.receiptFor.type ?? config.object, key: id, fields: body };
      }
      return { operations: [op] };
    }

    const path = config.path.replace(/\{([^}]+)\}/g, (_, name: string) => {
      const value = name === "key" ? message.key : read(payload, name);
      if (isBlank(value)) throw new PermanentHandlerError(`the path needs {${name}}, which is empty in the message`);
      return encodeURIComponent(String(value));
    });
    return { operations: [{ method: config.method, path, body }] };
  };
  return Object.assign(handler, { fieldMap: config });
}

function asObject(payload: unknown): Record<string, unknown> {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new PermanentHandlerError("the message has no payload object to map from");
  }
  return payload as Record<string, unknown>;
}

function read(obj: Record<string, unknown>, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (typeof cur !== "object" || cur === null || !(part in cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function isBlank(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === "string" && v.trim() === "");
}
