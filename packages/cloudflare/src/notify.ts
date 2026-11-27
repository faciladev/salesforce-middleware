/**
 * Where alerts go. A notifier receives a batch of notifications and throws if it couldn't
 * deliver them; the alert is then sent again on the next run instead of being marked as sent.
 */
import type { Notification } from "@salesforce-middleware/core";

export type Notifier = (notifications: Notification[]) => Promise<void>;

/**
 * Posts `{"text": "..."}` to a webhook URL. Slack incoming webhooks, Mattermost, Discord's Slack
 * endpoint and Google Chat all accept this shape.
 */
export function webhookNotifier(url: string, opts: { name?: string; fetch?: typeof fetch } = {}): Notifier {
  const doFetch = opts.fetch ?? ((input, init) => fetch(input, init));
  const name = opts.name ?? "salesforce-middleware";
  return async (notifications) => {
    const text = notifications
      .map((n) => `${n.kind === "firing" ? "ALERT" : "RESOLVED"} [${name}] ${n.message}`)
      .join("\n");
    const res = await doFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    if (!res.ok) throw new Error(`alert webhook answered ${res.status}`);
  };
}
