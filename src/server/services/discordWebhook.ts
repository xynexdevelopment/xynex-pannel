import { readJSON } from "./db.js";
import { assertPublicHttpUrl } from "../utils/security.js";

// Fires a Discord embed to the admin-configured webhook whenever a notable
// server event happens (created, deleted, suspended, unsuspended). Fails
// silently — a webhook hiccup (bad URL, Discord downtime, no internet on
// this node) should never break the actual server action it's reporting on.
export async function notifyDiscord(opts: {
  title: string;
  description: string;
  color?: number; // decimal RGB, e.g. 0x22c55e for green
  fields?: { name: string; value: string; inline?: boolean }[];
}) {
  try {
    const settings = (await readJSON("settings.json")) || {};
    if (!settings.discordNotifyServerEvents || !settings.discordWebhookUrl) return;

    const payload = {
      embeds: [
        {
          title: opts.title,
          description: opts.description,
          color: opts.color ?? 0x6366f1,
          fields: opts.fields || [],
          timestamp: new Date().toISOString(),
        },
      ],
    };

    await assertPublicHttpUrl(settings.discordWebhookUrl);
    await fetch(settings.discordWebhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.warn("Discord webhook notification failed:", err);
  }
}


// Operational alerts (node offline, high CPU/RAM/disk ...). Independent of the "server events" toggle; switched off with
// settings.alertsEnabled = false. Like notifyDiscord it never throws - an alert channel problem must not break monitoring.
export async function notifyAlert(opts: { type: "firing" | "reminder" | "resolved"; title: string; detail: string; since?: number }) {
  try {
    const settings = (await readJSON("settings.json")) || {};
    if (settings.alertsEnabled === false || !settings.discordWebhookUrl) return;
    await assertPublicHttpUrl(settings.discordWebhookUrl);
    const color = opts.type === "resolved" ? 0x22c55e : opts.type === "reminder" ? 0xf59e0b : 0xef4444;
    const prefix = opts.type === "resolved" ? "\u2705 Resolved: " : opts.type === "reminder" ? "\u23f0 Still firing: " : "\ud83d\udea8 ";
    await fetch(settings.discordWebhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        embeds: [{
          title: `${prefix}${opts.title}`.slice(0, 250),
          description: opts.detail.slice(0, 1000),
          color,
          fields: opts.since ? [{ name: "Since", value: new Date(opts.since).toISOString(), inline: true }] : [],
          timestamp: new Date().toISOString(),
        }],
      }),
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    // intentionally silent
  }
}
