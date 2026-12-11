/**
 * Cleanuparr: strikes and removals from its queue cleaner and malware blocker.
 *
 * Cleanuparr has no plain JSON webhook, so the bot pretends to be one of the
 * servers it can notify. Gotify is the one to use: Cleanuparr posts to
 * <server URL>/message?token=<application token>, so with the server URL set to
 * http://mediahub-bot:8787/webhook/cleanuparr and the token set to
 * WEBHOOK_SECRET it lands at /webhook/cleanuparr/message?token=… (see
 * modules/webhooks.ts). Apprise (API mode) and Discord-shaped bodies are read
 * too, in case they arrive some other way.
 *
 * Every provider gets the same thing: a title that says what happened ("Strike
 * received with reason: Stalled", "Deleting item from queue with reason:
 * FailedImport"), a description (the release name) and a list of fields (Hash,
 * Instance type, Strike count, Reason…). There's no event-type field, so the
 * title is what tells them apart.
 */
import type { AlertEvent, CleanuparrEvent, CleanuparrKind, InboundEvent } from "../notify/events.js";
import { str } from "../notify/events.js";

/** The field names Cleanuparr uses (any case), so a release name with a colon isn't read as a field. */
const KNOWN = new Set(
  [
    "strike type",
    "strike count",
    "hash",
    "instance type",
    "url",
    "rule name",
    "reason",
    "removed from client?",
    "category",
    "ratio",
    "seeding hours",
    "tag",
    "old category",
    "new category",
    "item",
    "grabbed",
    "search type",
    "search reason",
    "instance",
    "duration",
    "searched",
    "upgrades grabbed",
    "test time",
    "provider type",
  ].map((k) => k.toLowerCase()),
);

export interface CleanuparrMessage {
  title: string;
  description: string;
  fields: Record<string, string>;
}

/** Title, description and fields, whichever provider's shape the body has. */
export function readCleanuparr(body: any): CleanuparrMessage | undefined {
  if (!body || typeof body !== "object") return undefined;
  // Discord: { embeds: [{ title, description, fields: [{ name, value }] }] }
  const embed = Array.isArray(body.embeds) ? body.embeds[0] : undefined;
  if (embed && typeof embed === "object") {
    const fields: Record<string, string> = {};
    for (const f of Array.isArray(embed.fields) ? embed.fields : []) {
      const k = str(f?.name);
      if (k) fields[k.toLowerCase()] = str(f?.value) ?? "";
    }
    return { title: str(embed.title) ?? "", description: str(embed.description) ?? "", fields };
  }
  // Gotify: { title, message } with "**Key:** value" paragraphs. Apprise: { title, body } with "Key: value" lines.
  const title = str(body.title);
  const text = typeof body.message === "string" ? body.message : typeof body.body === "string" ? body.body : undefined;
  if (!title && !text) return undefined;
  const fields: Record<string, string> = {};
  const desc: string[] = [];
  for (const raw of (text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const bold = /^\*\*(.{1,40}?):\*\*\s?(.*)$/.exec(line);
    if (bold) {
      fields[bold[1]!.trim().toLowerCase()] = bold[2]!.trim();
      continue;
    }
    const plain = /^([^:]{1,40}):\s?(.*)$/.exec(line);
    if (plain && KNOWN.has(plain[1]!.trim().toLowerCase())) {
      fields[plain[1]!.trim().toLowerCase()] = plain[2]!.trim();
      continue;
    }
    desc.push(line);
  }
  return { title: title ?? "", description: desc.join("\n"), fields };
}

const KINDS: Array<[RegExp, CleanuparrKind]> = [
  [/^strike received with reason:\s*(\w+)/i, "strike"],
  [/^deleting item from queue with reason:\s*(\w+)/i, "removed"],
  [/^imported a download the arr had blocked/i, "forceImported"],
  [/^cleaned item from download client with reason:\s*(\w+)/i, "cleaned"],
  [/^stopped item in download client with reason:\s*(\w+)/i, "stopped"],
  [/^(category changed|tag added)/i, "category"],
  [/^search triggered/i, "search"],
  [/^download grabbed/i, "grabbed"],
  [/^seeker cycle completed/i, "seeker"],
  [/^test notification/i, "test"],
];

/** What a Cleanuparr notification says happened, in a shape the bot can act on. */
export function cleanuparrEvent(body: any): CleanuparrEvent | undefined {
  const m = readCleanuparr(body);
  if (!m || !m.title) return undefined;
  let kind: CleanuparrKind = "other";
  let reason: string | undefined;
  for (const [re, k] of KINDS) {
    const hit = re.exec(m.title);
    if (hit) {
      kind = k;
      reason = hit[1] && k !== "category" ? hit[1] : undefined;
      break;
    }
  }
  const f = m.fields;
  reason = f["reason"] || f["strike type"] || reason;
  const instance = (f["instance type"] ?? "").toLowerCase();
  const app = instance === "radarr" || instance === "sonarr" || instance === "lidarr" ? instance : undefined;
  const hash = f["hash"] ? f["hash"].toLowerCase() : undefined;
  const strikes = f["strike count"] ? Number(f["strike count"]) : undefined;
  const removed = f["removed from client?"];
  // The release name, or for a search the title searched for.
  const item = (kind === "search" || kind === "grabbed" ? f["item"] : undefined) || m.description.split("\n")[0] || "";
  return {
    type: "cleanuparr",
    source: "cleanuparr",
    kind,
    reason,
    item,
    hash,
    app,
    strikes: Number.isFinite(strikes) ? strikes : undefined,
    removedFromClient: removed === undefined ? undefined : /^true$/i.test(removed),
    title: m.title,
    fields: f,
    dedupeKey: `cleanuparr:${kind}:${hash ?? item}:${reason ?? ""}:${strikes ?? ""}`,
  };
}

/** Human words for Cleanuparr's reasons (admins see these). */
export function reasonText(reason: string | undefined): string {
  switch (reason) {
    case "Stalled":
      return "stalled";
    case "FailedImport":
      return "couldn't be imported";
    case "DownloadingMetadata":
      return "stuck fetching its details";
    case "SlowSpeed":
      return "too slow";
    case "SlowTime":
      return "would take too long";
    case "AllFilesSkipped":
    case "AllFilesSkippedByQBit":
      return "every file in it was skipped";
    case "AllFilesBlocked":
    case "AtLeastOneFileBlocked":
      return "it had blocked files (likely fake or malware)";
    case "DownloadFailed":
      return "the download failed";
    case "Errored":
      return "the download client reported an error";
    default:
      return reason ? reason.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase() : "no reason given";
  }
}

/**
 * Webhook parser: the structured event (for the automations and request trackers to act on),
 * plus an admin notice for the things worth hearing about. Strikes and searches are only
 * acted on, not posted: Cleanuparr sends a lot of them.
 */
export function parseCleanuparr(body: any): InboundEvent[] {
  const ev = cleanuparrEvent(body);
  if (!ev) return [];
  const out: InboundEvent[] = [ev];
  const name = ev.item || "a download";
  const where = ev.app ? ` (${ev.app[0]!.toUpperCase()}${ev.app.slice(1)})` : "";
  const alert = (level: AlertEvent["level"], title: string, message?: string): AlertEvent => ({
    type: "alert",
    source: "cleanuparr",
    level,
    title,
    message,
    dedupeKey: ev.dedupeKey,
  });
  if (ev.kind === "test") out.push(alert("ok", "Cleanuparr is connected", "Strikes and removals from Cleanuparr will reach the bot."));
  else if (ev.kind === "removed")
    out.push(
      alert(
        "warn",
        `Cleanuparr removed ${name}${where}`,
        `Reason: ${reasonText(ev.reason)}.${ev.removedFromClient === false ? " It's still in the download client (kept seeding)." : ""}`,
      ),
    );
  else if (ev.kind === "forceImported")
    out.push(alert("info", `Cleanuparr imported ${name}${where}`, "It was blocked from importing, and every reason was safe to force past."));
  return out;
}
