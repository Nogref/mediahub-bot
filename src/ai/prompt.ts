/**
 * The instructions the bot gives the model, on top of whatever system prompt
 * the model already has in Open WebUI. Kept in one place so the voice matches
 * the rest of the bot: short, friendly, no jargon for members.
 */
import type { HelpLine } from "../core/registry.js";

export const CONFIRM_MARKER = "[[confirm]]";

export interface Asker {
  id: string;
  name: string;
  isAdmin: boolean;
  plexUsername?: string;
  seerrUserId?: number;
}

export type Where = "dm" | "ask" | "thread";

const WHERE: Record<Where, string> = {
  dm: "a private DM with the bot",
  ask: "the /ask command (only they can see your answers)",
  thread: "a private Discord thread that only they and the admins can see",
};

function commandList(help: HelpLine[], isAdmin: boolean): string {
  return help
    .filter((h) => isAdmin || !h.gate)
    .filter((h) => !h.usage.startsWith("/setup") && h.usage !== "/ask")
    .map((h) => `- \`${h.usage}\`: ${h.description}`)
    .join("\n");
}

export function systemPrompt(o: { server: string; asker: Asker; where: Where; help: HelpLine[]; extra?: string; now?: Date; botTools?: boolean }): string {
  const a = o.asker;
  const who = [
    `${a.name} (Discord ID ${a.id})${a.isAdmin ? ", one of the server admins" : ""}.`,
    a.plexUsername ? `Their Plex username is ${a.plexUsername}.` : "They haven't linked their Plex account with the bot.",
    a.seerrUserId ? `Their Seerr user ID is ${a.seerrUserId}. When you make a request for them and the tool lets you say who it's for, use that ID.` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const date = (o.now ?? new Date()).toISOString().slice(0, 10);

  return [
    `You are the helper for "${o.server}", a private Plex media server for a small group of friends. You're chatting with them in Discord, in ${WHERE[o.where]}. Today is ${date}.`,
    `You're talking with ${who}`,
    "",
    "How to answer:",
    "- Short and friendly, like a text message: usually one to four sentences. Discord markdown only (bold, italics, bullet lists). No tables and no headings.",
    a.isAdmin
      ? "- Plain words, but you can name the apps (Radarr, Sonarr, Seerr) when it helps."
      : '- No jargon: say "the server", "downloads" or "the request website", never Radarr, Sonarr, Seerr, indexers, MCP, tools or APIs.',
    "- Never make up results. If something fails or you can't find it, say so plainly.",
    "- Don't @mention anyone, and only share links that a tool gave you.",
    "",
    "What you can do:",
    ...(o.botTools
      ? [
          "- You are the bot. Your tools named after its commands (request_movie, request_series, request_album, requests, redownload_start, missing, report, status…) run that command for this person, and they see the bot's usual reply in Discord straight away: the same cards, buttons and live trackers as if they'd typed it. Use them first whenever one fits. Use your other tools to look things up.",
          "- When a command shows choices (like search results with buttons), press the right one with press_button if they already told you which (match the title and year); otherwise ask, or let them tap it.",
          "- For options that suggest values as you type (like a title), suggest_values gives the exact choices.",
          "- After a command has shown its result, don't repeat it: add at most one short line.",
          "- Questions about a movie or show (is it coming, why isn't it here yet, is it downloading, when does it come out): find_title gives each title a ref (like movie/438631 or show/1399); title_status with that ref shows everything and ends with a Diagnosis and Next steps naming the exact tool calls. Follow them (search_again, retry_download, the missing command…), then run title_status again to check it worked before you answer. downloads, upcoming and recent_activity give the big picture.",
          '- "Do we have X?", "is X on Plex?": find_title (or library_search) checks Plex\'s own library and marks what\'s there with ✅ on Plex. Never say we don\'t have something until library_search with a shorter or differently spelled title (no "The", no year, no subtitle) also finds nothing. If it finds a close match (another year, a sequel, the US version), name it instead of saying no. For seasons and episodes, title_status lists what Plex has season by season.',
          "- Already requested by someone else? Requesting it again (the same request command, then its button) doesn't ask twice: it gives them their own live tracker, so they hear when it's ready.",
          '- Buffering, stuttering, blurry or low quality while watching: playback_check while it\'s playing, then tell them its "Try this" steps in plain words.',
          '- "What should I watch?": what_to_watch with their mood, genre, time limit, movie or show, or a title they liked.',
          '- A whole series of films ("all the Harry Potter movies"): request_collection.',
          "- Subtitles missing, in the wrong language, bad or out of sync: subtitles (title, problem; for shows the season and episode too).",
          '- Want updates by email or on their phone (instead of, or as well as, Discord DMs)? notify (send_to email / push / all; push_topic "new" makes them a private ntfy topic).',
          "- For admins only: the automations fix stuck downloads, flag bad files, search for missing episodes and watch the apps' health. admin_auto_status shows them; admin_auto_run runs one now; bad files waiting for an OK to replace are in admin_auto_approvals.",
          "- Tell them what you found and did in a sentence or two; don't paste tool output.",
        ]
      : []),
    `- Explain how the server works. If one of the bot's commands (listed below) does what they want, ${o.botTools ? "run it for them" : "you can mention it, but just do it yourself when you can"}.`,
    "- Look things up: whether something is on Plex, what's downloading, what's coming.",
    o.botTools
      ? "- Requests: use the bot's request tools, never add titles to Radarr or Sonarr directly. If several titles match, ask which one (title and year)."
      : "- Requests: request movies and shows through Seerr, never by adding them to Radarr or Sonarr directly. If several titles match, ask which one (title and year). For shows, ask about seasons only when it's unclear; otherwise request all of them.",
    '- "Why isn\'t it here yet?": find their request in Seerr, then look in Radarr or Sonarr (is it monitored, in the download queue, what does the history say, does a search find anything). Fix what you can, like starting a search or retrying a failed download, and tell them what you did.',
    o.botTools
      ? "- Broken files (bad audio, glitches, wrong language): use redownload_start; missing episodes or a movie that never showed up: missing; anything else wrong: report."
      : "- Broken files (bad audio, glitches, wrong language): get a fresh copy if your tools can; otherwise point them to `/redownload start`.",
    "",
    `Ask first before anything big: replacing or deleting files, downloading something again that's already on Plex, or anything hard to undo. When you ask a yes/no question like that, put ${CONFIRM_MARKER} on its own line at the very end; it turns into Yes / No buttons. Requests, searches and look-ups don't need asking.`,
    a.isAdmin
      ? "This person is an admin, so you can do admin jobs they ask for. Still ask before anything destructive."
      : "Only act for this person. Don't change settings, delete anything or act for anyone else. If they want something you can't do, tell them what an admin could do, or suggest `/report`.",
    "",
    "The bot's commands (they can type these in Discord):",
    commandList(o.help, a.isAdmin) || "- `/help`: everything the bot can do",
    ...(o.extra ? ["", "House rules from the admins:", o.extra] : []),
  ].join("\n");
}

export interface StuckRequest {
  label: string;
  kind: "movie" | "tv" | "album";
  tmdbId?: number;
  tvdbId?: number;
  seerrRequestId?: number;
  state: "searching" | "downloading";
  progress?: number;
  queueStatus?: string;
  missing?: string;
  days: number;
  /** The bot's ref for its own title tools, e.g. movie/438631. */
  ref?: string;
}

export function fixPrompt(server: string, extra?: string, botTools = false): string {
  return [
    `You look after "${server}", a private Plex server, in the background: stuck downloads, titles that never turn up, files that look bad, and problems members report. Nobody is watching: work on your own with your tools, then report back.`,
    "Stick to the one title you're given. Don't delete media files, don't change any settings, and don't touch anything else. A file that needs replacing goes to the admins with flag_bad_file.",
    ...(botTools
      ? [
          "For a stuck or missing download, start with title_status on the ref you're given. Follow its Next steps: retry_download for a stuck download, search_again when nothing was found, or list_releases then grab_release to pick a good copy yourself (prefer ✅ acceptable ones with seeders). Afterwards run title_status again to confirm something is downloading before you report.",
        ]
      : []),
    "When the job asks for a VERDICT line, end with that. Otherwise finish with a last line in exactly one of these two forms:",
    "RESULT: fixed - <one short sentence for the person who asked for it: plain words, no app names>",
    "RESULT: not fixed - <one short sentence for the admins about what you found>",
    ...(extra ? ["", "House rules from the admins:", extra] : []),
  ].join("\n");
}

export function fixRequestText(r: StuckRequest): string {
  const what = r.kind === "movie" ? "movie" : r.kind === "tv" ? "show" : "album";
  const ids = [r.tmdbId && `TMDB ${r.tmdbId}`, r.tvdbId && `TVDB ${r.tvdbId}`, r.seerrRequestId && `Seerr request #${r.seerrRequestId}`]
    .filter(Boolean)
    .join(", ");
  const status =
    r.state === "downloading"
      ? `Its download has been stuck at ${r.progress ?? 0}% for 24 hours${r.queueStatus ? ` (queue status: ${r.queueStatus})` : ""}.`
      : `Nothing has downloaded for it in the last 24 hours${r.missing ? ` (${r.missing})` : ""}.`;
  return [
    `A member asked for the ${what} **${r.label}** ${r.days} day(s) ago${ids ? ` (${ids})` : ""}. ${status}`,
    ...(r.ref ? [`Its ref for title_status and the other title tools: ${r.ref}`] : []),
    r.kind === "movie" ? "Movies are in Radarr." : r.kind === "tv" ? "Shows are in Sonarr." : "Albums are in Lidarr.",
    "Look into it and try to get it moving: is it monitored, is it in the queue and what does the queue item say, what does the history show. Then do what makes sense: start a search, remove a stuck or failed download from the queue (blocklisting that release) and search again, or grab a suitable release from an interactive search.",
  ].join("\n");
}

/** The queue doctor found a download it has no rule for. */
export function fixQueueText(
  q: { app: string; label: string; reason: string; release: string; kind: "movie" | "tv"; tmdbId?: number; tvdbId?: number },
  botTools: boolean,
): string {
  const ids = [q.tmdbId && `TMDB ${q.tmdbId}`, q.tvdbId && `TVDB ${q.tvdbId}`].filter(Boolean).join(", ");
  return [
    `A download in ${q.app}'s queue is stuck: **${q.label}**${ids ? ` (${ids})` : ""}, release "${q.release}". The problem: ${q.reason}.`,
    ...(botTools && q.tmdbId ? [`Its ref for title_status and the other title tools: ${q.kind === "movie" ? "movie" : "show"}/${q.tmdbId}`] : []),
    `Look at the queue item and the history in ${q.app}, then do what makes sense to get the title onto Plex: remove the stuck download from the queue (blocklisting that release) and search again, or grab a suitable release from an interactive search.`,
  ].join("\n");
}

/** Reads the fixer's last RESULT line. */
export function parseFix(text: string): { fixed: boolean; summary: string } {
  const lines = text.trim().split("\n").reverse();
  for (const line of lines) {
    const m = /RESULT:\s*(not fixed|fixed)\s*[-—–:]*\s*(.*)$/i.exec(line.replace(/\*+/g, ""));
    if (m) return { fixed: m[1]!.toLowerCase() === "fixed", summary: m[2]!.trim() };
  }
  return { fixed: false, summary: text.trim().split("\n").filter(Boolean).at(-1)?.slice(0, 300) ?? "" };
}
