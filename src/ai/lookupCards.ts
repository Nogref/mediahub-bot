/**
 * Cards for the AI's look-up tools on the Open WebUI website (find_title,
 * library_search, title_status, downloads, upcoming, recently_added,
 * recent_activity). They're Discord-style messages (embeds + buttons), so the
 * card app draws them like the commands' own cards, and their buttons are
 * real bot buttons: "Request" is the /request button (the card turns into a
 * live tracker), the rest are handled by the AI module ("aiw:…").
 */
import { truncate } from "../core/discord.js";

type Json = Record<string, unknown>;
export interface CardPayload {
  content?: string;
  embeds: Json[];
  components: Json[];
  files?: Array<{ attachment: Buffer; name: string }>;
}

export const CardColors = { plex: 0x2ecc71, wait: 0xf1c40f, none: 0x5865f2, bad: 0xe74c3c, muted: 0x95a5a6, dl: 0x5865f2 } as const;
const Style = { primary: 1, secondary: 2, success: 3, danger: 4, link: 5 } as const;

export type Button = Json & { type: 2 };
export const btn = (label: string, customId: string, style: number = Style.secondary, emoji?: string): Button => ({
  type: 2,
  style,
  label: truncate(label, 80),
  custom_id: customId.slice(0, 100),
  ...(emoji ? { emoji: { name: emoji } } : {}),
});
export const linkBtn = (label: string, url: string, emoji?: string): Button => ({
  type: 2,
  style: Style.link,
  label: truncate(label, 80),
  url,
  ...(emoji ? { emoji: { name: emoji } } : {}),
});

/** Buttons into rows (5 a row, 5 rows at most, as Discord allows). */
export function rows(groups: Button[][]): Json[] {
  const out: Json[] = [];
  for (const g of groups) {
    for (let i = 0; i < g.length && out.length < 5; i += 5) out.push({ type: 1, components: g.slice(i, i + 5) });
  }
  return out.slice(0, 5);
}

export function bar(p: number): string {
  const filled = Math.round(Math.min(100, Math.max(0, p)) / 10);
  return `${"▰".repeat(filled)}${"▱".repeat(10 - filled)} ${Math.round(p)}%`;
}

const short = (title: string, max = 28) => truncate(title, max);
export const ts = (ms: number, style = "R") => `<t:${Math.floor(ms / 1000)}:${style}>`;

// ---- find_title ----------------------------------------------------------------------

export interface FindRow {
  kind: "movie" | "show";
  tmdbId: number;
  title: string;
  year?: number;
  poster?: string;
  url?: string;
  overview?: string;
  /** "plex": on Plex (checked against Plex); "partial"; "requested"; "pending" (waiting for approval); "deleted"; "blocked"; "none". */
  status: "plex" | "partial" | "requested" | "pending" | "deleted" | "blocked" | "none";
  plexLine?: string;
  plexUrl?: string;
}

const STATUS_LINE: Record<FindRow["status"], string> = {
  plex: "✅ **On Plex**",
  partial: "🟡 **Partly on Plex**",
  requested: "⏳ Requested, on its way",
  pending: "⏳ Requested, waiting for an admin to approve it",
  deleted: "🗑️ Was on Plex, but got deleted",
  blocked: "🚫 Can't be requested",
  none: "➕ Not requested yet",
};
const STATUS_COLOR: Record<FindRow["status"], number> = {
  plex: CardColors.plex,
  partial: CardColors.wait,
  requested: CardColors.wait,
  pending: CardColors.wait,
  deleted: CardColors.muted,
  blocked: CardColors.muted,
  none: CardColors.none,
};

export function findCard(query: string, found: FindRow[], alsoOnPlex: FindRow[], canRequest: boolean): CardPayload {
  const all = [...found, ...alsoOnPlex].slice(0, 6);
  const embeds = all.map((r, k) => {
    const label = `${r.title}${r.year ? ` (${r.year})` : ""}`;
    const lines = [r.status === "plex" || r.status === "partial" ? `${STATUS_LINE[r.status]}${r.plexLine ? ` · ${r.plexLine}` : ""}` : STATUS_LINE[r.status]];
    if (r.overview) lines.push(truncate(r.overview, 180));
    return {
      title: truncate(`${k + 1}. ${r.kind === "movie" ? "🎬" : "📺"} ${label}`, 256),
      ...(r.url ? { url: r.url } : {}),
      description: lines.join("\n"),
      color: STATUS_COLOR[r.status],
      ...(r.poster ? { thumbnail: { url: r.poster } } : {}),
    };
  });
  const groups = all.map((r, k) => {
    const row: Button[] = [];
    const name = `${k + 1}. ${short(r.title)}`;
    if (r.status === "plex" && r.plexUrl) row.push(linkBtn(`Watch ${name}`, r.plexUrl, "▶️"));
    else if ((r.status === "none" || r.status === "deleted" || r.status === "partial") && canRequest)
      row.push(btn(`Request ${name}`, `seerr:${r.kind === "movie" ? "movie" : "tv"}:${r.tmdbId}`, Style.primary));
    // Someone already asked: their own live tracker for it.
    else if ((r.status === "requested" || r.status === "pending") && canRequest)
      row.push(btn(`Notify me: ${name}`, `seerr:${r.kind === "movie" ? "movie" : "tv"}:${r.tmdbId}`, Style.secondary, "🔔"));
    row.push(btn(r.status === "plex" || row.length ? "Details" : `Details: ${name}`, `aiw:status:${r.kind}:${r.tmdbId}`));
    return row;
  });
  return { content: `🔎 Matches for **${truncate(query, 80)}**`, embeds, components: rows(groups) };
}

// ---- library_search / recently_added ------------------------------------------------------

export interface LibRow {
  kind: "movie" | "show";
  title: string;
  year?: number;
  tmdbId?: number;
  line: string;
  /** "attachment://…" for a Plex poster, or a URL. */
  poster?: string;
  plexUrl?: string;
  loose?: boolean;
}

export function libraryCard(heading: string, items: LibRow[], footer: string, files?: CardPayload["files"], emptyQuery?: string): CardPayload {
  if (!items.length) {
    return {
      embeds: [
        { title: "❌ Not on Plex", description: `Nothing on Plex matches **${truncate(emptyQuery ?? "", 80)}**.\n-# ${footer}`, color: CardColors.muted },
      ],
      components: emptyQuery ? rows([[btn("Find it to request", `aiw:find:${emptyQuery.slice(0, 80)}`, Style.primary, "🔎")]]) : [],
    };
  }
  const embeds = items.slice(0, 8).map((r) => ({
    title: truncate(`${r.kind === "movie" ? "🎬" : "📺"} ${r.title}${r.year ? ` (${r.year})` : ""}`, 256),
    description: `${r.line}${r.loose ? "\n-# Loose match: check it's the one you mean." : ""}`,
    color: r.loose ? CardColors.muted : CardColors.plex,
    ...(r.poster ? { thumbnail: { url: r.poster } } : {}),
  }));
  const buttons = items
    .slice(0, 8)
    .map((r) =>
      r.plexUrl
        ? linkBtn(short(r.title, 30), r.plexUrl, "▶️")
        : r.tmdbId
          ? btn(`Details: ${short(r.title, 30)}`, `aiw:status:${r.kind}:${r.tmdbId}`)
          : undefined,
    )
    .filter((b): b is Button => Boolean(b));
  return { content: heading, embeds, components: rows([buttons.slice(0, 4), buttons.slice(4, 8)].filter((g) => g.length)), files, ...(footer ? {} : {}) };
}

// ---- title_status -----------------------------------------------------------------------

export interface TitleBits {
  kind: "movie" | "show";
  tmdbId: number;
  label: string;
  poster?: string;
  url?: string;
  onPlex?: boolean;
  plexLines: string[];
  requestLines: string[];
  appLine?: string;
  seasons?: string[];
  downloads: Array<{ what: string; progress: number; eta?: string; stuck?: string; queueId: number }>;
  diagnosis: string[];
  /** Buttons that make sense now. */
  canRequest?: boolean;
  /** Someone already asked for it: "Notify me too" (their own tracker). */
  canFollow?: boolean;
  searchSeason?: number | "all";
  plexUrl?: string;
}

export function titleCard(b: TitleBits): CardPayload {
  const color = b.downloads.some((d) => d.stuck)
    ? CardColors.bad
    : b.downloads.length
      ? CardColors.dl
      : b.onPlex
        ? CardColors.plex
        : b.requestLines.length
          ? CardColors.wait
          : CardColors.none;
  const lines: string[] = [...b.plexLines];
  if (b.requestLines.length) lines.push(...b.requestLines);
  for (const d of b.downloads.slice(0, 4)) {
    lines.push(
      d.stuck
        ? `⚠️ **${d.what}** is stuck: ${truncate(d.stuck, 160)}`
        : `⬇️ ${b.downloads.length > 1 ? `${d.what} ` : "Downloading "}${bar(d.progress)}${d.eta ? ` · done ${d.eta}` : ""}`,
    );
  }
  if (b.downloads.length > 4) lines.push(`…and ${b.downloads.length - 4} more downloading`);
  const fields: Json[] = [];
  if (b.seasons?.length) fields.push({ name: "Seasons", value: truncate(b.seasons.join("\n"), 1024) });
  if (b.diagnosis.length) fields.push({ name: "What's going on", value: truncate(b.diagnosis.join(" "), 1024) });
  const buttons: Button[] = [];
  if (b.plexUrl && b.onPlex) buttons.push(linkBtn("Watch on Plex", b.plexUrl, "▶️"));
  if (b.canRequest) buttons.push(btn("Request it", `seerr:${b.kind === "movie" ? "movie" : "tv"}:${b.tmdbId}`, Style.primary));
  else if (b.canFollow) buttons.push(btn("Notify me too", `seerr:${b.kind === "movie" ? "movie" : "tv"}:${b.tmdbId}`, Style.secondary, "🔔"));
  const stuck = b.downloads.find((d) => d.stuck);
  if (stuck) buttons.push(btn("Retry the download", `aiw:retry:${b.kind}:${b.tmdbId}:${stuck.queueId}`, Style.danger, "🔁"));
  if (b.searchSeason !== undefined)
    buttons.push(
      btn(
        b.searchSeason === "all" ? "Search again" : `Search for season ${b.searchSeason}`,
        `aiw:search:${b.kind}:${b.tmdbId}${b.searchSeason === "all" ? "" : `:${b.searchSeason}`}`,
        Style.secondary,
        "🔎",
      ),
    );
  return {
    embeds: [
      {
        title: truncate(`${b.kind === "movie" ? "🎬" : "📺"} ${b.label}`, 256),
        ...(b.url ? { url: b.url } : {}),
        description: truncate(lines.join("\n"), 4000),
        color,
        ...(b.poster ? { thumbnail: { url: b.poster } } : {}),
        ...(fields.length ? { fields } : {}),
        ...(b.appLine ? { footer: { text: b.appLine } } : {}),
      },
    ],
    components: rows([buttons]),
  };
}

// ---- downloads ------------------------------------------------------------------------------

export interface DownloadRow {
  kind: "movie" | "show";
  tmdbId?: number;
  what: string;
  progress: number;
  eta?: number;
  state?: string;
  stuck?: string;
  queueId: number;
  poster?: string;
}

export function downloadsCard(items: DownloadRow[]): CardPayload {
  if (!items.length) return { embeds: [{ title: "⬇️ Downloads", description: "Nothing is downloading right now.", color: CardColors.muted }], components: [] };
  const stuck = items.filter((d) => d.stuck).length;
  const embeds = items.slice(0, 8).map((d) => ({
    title: truncate(`${d.kind === "movie" ? "🎬" : "📺"} ${d.what}`, 256),
    description: d.stuck
      ? `⚠️ **Stuck:** ${truncate(d.stuck, 200)}`
      : `${bar(d.progress)}${d.eta ? ` · done ${ts(d.eta)}` : d.state && d.state !== "downloading" ? ` · ${d.state}` : ""}`,
    color: d.stuck ? CardColors.bad : CardColors.dl,
    ...(d.poster ? { thumbnail: { url: d.poster } } : {}),
  }));
  if (items.length > 8) embeds.push({ title: `…and ${items.length - 8} more`, description: "", color: CardColors.muted } as never);
  const retry = items
    .filter((d) => d.stuck && d.tmdbId)
    .slice(0, 5)
    .map((d) => btn(`Retry ${short(d.what, 30)}`, `aiw:retry:${d.kind}:${d.tmdbId}:${d.queueId}`, Style.danger, "🔁"));
  return {
    content: `⬇️ **${items.length} download${items.length === 1 ? "" : "s"}**${stuck ? ` · ⚠️ ${stuck} stuck` : ""}`,
    embeds,
    components: rows([retry]),
  };
}

// ---- upcoming / recent activity ----------------------------------------------------------------

export function listCard(title: string, groups: Array<{ heading?: string; lines: string[] }>, empty: string, color: number = CardColors.none): CardPayload {
  const text = groups
    .filter((g) => g.lines.length)
    .map((g) => `${g.heading ? `**${g.heading}**\n` : ""}${g.lines.join("\n")}`)
    .join("\n\n");
  return { embeds: [{ title, description: truncate(text || empty, 4000), color: text ? color : CardColors.muted }], components: [] };
}

// ---- what to watch -----------------------------------------------------------------------

export interface WatchRow extends LibRow {
  summary?: string;
}

/** Picks with posters and Watch links, and "Something else" (same question, new picks). */
export function watchCard(heading: string, picks: WatchRow[], again: string, files?: CardPayload["files"]): CardPayload {
  if (!picks.length) {
    return {
      embeds: [{ title: "🍿 Nothing fits that", description: "Nothing on Plex matches all of that. Try fewer conditions.", color: CardColors.muted }],
      components: [],
    };
  }
  const embeds = picks.map((r) => ({
    title: truncate(`${r.kind === "movie" ? "🎬" : "📺"} ${r.title}${r.year ? ` (${r.year})` : ""}`, 256),
    description: [r.line, r.summary ? truncate(r.summary, 220) : ""].filter(Boolean).join("\n"),
    color: CardColors.none,
    ...(r.poster ? { thumbnail: { url: r.poster } } : {}),
  }));
  const watch = picks.filter((r) => r.plexUrl).map((r) => linkBtn(short(r.title, 30), r.plexUrl!, "▶️"));
  return { content: heading, embeds, components: rows([watch, [btn("Something else", again, Style.secondary, "🎲")]]), files };
}
