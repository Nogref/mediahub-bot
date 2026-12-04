/**
 * Radarr / Sonarr / Seerr tools for the AI helper, built for an agent to find
 * its way: every title gets a `ref` ("movie/438631", "show/1399", TMDB IDs as
 * in Seerr), every tool takes refs, and title_status ends with a diagnosis in
 * plain words plus "Next:" lines with the exact calls to make. Errors say
 * which tool to use instead.
 *
 * Members: look-ups, "search again", and "retry" for a download that's
 * actually stuck. Admins (and the automatic stall fixer) also get release
 * lists, grabbing a specific release, removing downloads and monitoring.
 * Nothing here deletes files. The tool contract (ExtraTool, ToolOutput…) is in tools.ts.
 */
import type { Store, TrackedRequest } from "../core/db.js";
import type { ArrApi } from "../redownload/arr.js";
import { MediaStatus, posterUrl, type SeerrClient } from "../services/seerr.js";
import { describeItem, type LibItem, type LibraryIndex } from "./library.js";
import { ToolError, type ExtraTool, type ToolCtx, type ToolOutput } from "./tools.js";
import {
  downloadsCard,
  findCard,
  libraryCard,
  listCard,
  titleCard,
  watchCard,
  CardColors,
  ts,
  type CardPayload,
  type DownloadRow,
  type FindRow,
  type LibRow,
  type TitleBits,
  type WatchRow,
} from "./lookupCards.js";
import { describeQuery, labelOf, pickToWatch, runtime, type WatchQuery } from "./watch.js";
import { ago, episodeCode, percentDone, sizeLabel, type Json } from "../core/util.js";
export { ago };

export interface ArrToolDeps {
  seerr?: SeerrClient;
  radarr?: ArrApi;
  sonarr?: ArrApi;
  store: Store;
  /** What's actually on Plex (the source of truth for "do we have it?"). */
  library?: LibraryIndex;
  /** Plex posters and "watch on Plex" links for the website's cards. */
  plex?: { poster(thumb: string, width?: number, height?: number): Promise<Buffer>; webUrl(ratingKey: string): Promise<string | undefined> };
  /** Display name for a Discord user ID. */
  name?: (discordId: string) => Promise<string>;
}

const SEARCH_COOLDOWN_MS = 15 * 60_000;
const STUCK_AFTER_MS = 12 * 3_600_000;

// ---- small formatting helpers --------------------------------------------------

const day = (iso: string | undefined) => (iso ? new Date(iso).toISOString().slice(0, 10) : "?");
const gb = (bytes: number | undefined) => sizeLabel(bytes);
const pct = (size: number, left: number) => percentDone(size, left) ?? 0;
const ep = episodeCode;
const args = (o: Record<string, unknown>) => JSON.stringify(o);
const quality = (q: Json | undefined) => q?.quality?.name ?? q?.name ?? "?";

const SEERR_STATUS: Record<number, string> = {
  [MediaStatus.AVAILABLE]: "on Plex",
  [MediaStatus.PARTIALLY_AVAILABLE]: "partly on Plex",
  [MediaStatus.PROCESSING]: "requested, on its way",
  [MediaStatus.PENDING]: "requested, waiting for an admin to approve it",
  [MediaStatus.BLOCKLISTED]: "blocked from requests",
  [MediaStatus.DELETED]: "was on Plex but got deleted",
};
const REQUEST_STATUS: Record<number, string> = { 1: "waiting for approval", 2: "approved", 3: "declined", 4: "failed", 5: "completed" };

const EVENT: Record<string, string> = {
  grabbed: "grabbed",
  downloadFolderImported: "imported",
  downloadImported: "imported",
  downloadFailed: "download failed",
  importFailed: "import failed",
  downloadImportFailed: "import failed",
  downloadIgnored: "download ignored",
  movieFileDeleted: "file deleted",
  episodeFileDeleted: "file deleted",
  movieFileRenamed: "",
  episodeFileRenamed: "",
  movieFolderImported: "imported",
  seriesFolderImported: "imported",
};

// ---- refs ----------------------------------------------------------------------

export interface Ref {
  kind: "movie" | "show";
  tmdbId: number;
}

export function parseRef(raw: unknown): Ref {
  const m = /^(movie|show|tv|series)[/:](?:tmdb[/:])?(\d+)$/i.exec(String(raw ?? "").trim());
  if (!m) throw new ToolError(`"${String(raw)}" isn't a ref. Refs look like movie/438631 or show/1399: get one with find_title.`);
  return { kind: m[1]!.toLowerCase() === "movie" ? "movie" : "show", tmdbId: Number(m[2]) };
}
export const refOf = (kind: "movie" | "show", tmdbId: number | undefined) => (tmdbId ? `${kind}/${tmdbId}` : undefined);

interface Resolved {
  ref: string;
  kind: "movie" | "show";
  tmdbId: number;
  label: string;
  title: string;
  seerr?: Json;
  movie?: Json;
  series?: Json;
  /** On Plex: the item; null when Plex was checked and doesn't have it; undefined when Plex isn't connected. */
  plex?: LibItem | null;
}

/**
 * Is a queue item stuck (as opposed to downloading normally)? Returns the reason, in words for
 * the model; members may only retry downloads this calls stuck. The queue doctor
 * (auto/queueDoctor.ts, diagnose) makes its own, finer call about what to *do*, and usually
 * fixes these well before they'd count as stuck here (12 hours).
 */
export function stuckReason(q: Json, now = Date.now()): string | undefined {
  const status = String(q.status ?? "").toLowerCase();
  const tracked = String(q.trackedDownloadStatus ?? "").toLowerCase();
  const state = String(q.trackedDownloadState ?? "").toLowerCase();
  const messages = (q.statusMessages ?? []).flatMap((m: Json) => m.messages ?? []).filter(Boolean) as string[];
  const msg = messages.length ? `: ${messages.slice(0, 2).join("; ")}` : q.errorMessage ? `: ${q.errorMessage}` : "";
  if (state === "importblocked") return `downloaded but can't be imported${msg}`;
  if (state === "failed" || state === "failedpending" || status === "failed") return `the download failed${msg}`;
  if (tracked === "error" || tracked === "warning" || status === "warning") return `the download client reports a problem${msg}`;
  const added = q.added ? Date.parse(q.added) : NaN;
  if (
    Number.isFinite(added) &&
    now - added > STUCK_AFTER_MS &&
    Number(q.sizeleft ?? 0) > 0 &&
    !q.estimatedCompletionTime &&
    status !== "queued" &&
    status !== "paused"
  ) {
    return `no progress, added ${ago(q.added, now)}`;
  }
  return undefined;
}

function queueLine(q: Json, label: string): string {
  const progress = pct(Number(q.size ?? 0), Number(q.sizeleft ?? 0));
  const stuck = stuckReason(q);
  const eta = q.estimatedCompletionTime ? `, done ${ago(q.estimatedCompletionTime)}` : "";
  const state = q.trackedDownloadState && q.trackedDownloadState !== "downloading" ? ` · ${q.trackedDownloadState}` : "";
  return `• queue_id ${q.id} · ${label} · ${progress}%${eta}${state} · "${q.title ?? "?"}"${stuck ? `\n  ⚠ STUCK: ${stuck}` : ""}`;
}

function historyLines(items: Json[], max: number, labelFor?: (h: Json) => string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const h of [...items].sort((a, b) => Date.parse(b.date) - Date.parse(a.date))) {
    const what = EVENT[h.eventType] ?? h.eventType;
    if (!what) continue;
    const key = `${h.eventType}|${h.downloadId ?? h.sourceTitle}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const reason = h.data?.message ?? h.data?.reason ?? "";
    out.push(
      `• ${ago(h.date)} · ${what}${labelFor ? ` · ${labelFor(h)}` : ""} · "${h.sourceTitle ?? "?"}"${reason ? ` · ${String(reason).slice(0, 160)}` : ""}`,
    );
    if (out.length >= max) break;
  }
  return out;
}

/**
 * What people type vs. the title: "severance season 2" / "severance s02" →
 * "severance" (season 2). Quotes and "?" go too. ("… movie" endings are
 * handled by the library search, which tries the title with and without them.)
 */
export function cleanQuery(raw: string): { query: string; season?: number } {
  let q = raw
    .replace(/["“”?]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  let season: number | undefined;
  const m = /\s(?:season|series)\s*0*(\d{1,2})\b|\ss0*(\d{1,2})(?:e\d{1,3})?\b/i.exec(q);
  if (m) {
    season = Number(m[1] ?? m[2]);
    q = (q.slice(0, m.index) + q.slice(m.index + m[0].length)).trim();
  }
  return { query: q || raw.trim(), season };
}

export function arrTools(d: ArrToolDeps): ExtraTool[] {
  const { seerr, radarr, sonarr, library } = d;
  const cooldowns = new Map<string, number>();
  const releases = new Map<string, Map<string, { app: "radarr" | "sonarr"; guid: string; indexerId: number; title: string }>>();
  let libraryCache: { at: number; series: Json[] } | undefined;

  /** Plex posters as attachments for a card (best effort, a few at a time). */
  async function plexPosters(items: LibItem[]): Promise<{ files: NonNullable<CardPayload["files"]>; poster: Map<LibItem, string> }> {
    const files: NonNullable<CardPayload["files"]> = [];
    const poster = new Map<LibItem, string>();
    if (!d.plex) return { files, poster };
    await Promise.all(
      items.slice(0, 8).map(async (it, k) => {
        if (!it.thumb) return;
        const buf = await d.plex!.poster(it.thumb, 160, 240).catch(() => undefined);
        if (!buf?.length) return;
        const name = `poster${k}.jpg`;
        files.push({ attachment: buf, name });
        poster.set(it, `attachment://${name}`);
      }),
    );
    return { files, poster };
  }
  const plexLink = (it: LibItem | null | undefined) => (it && d.plex ? d.plex.webUrl(it.ratingKey).catch(() => undefined) : Promise.resolve(undefined));
  const RES_NAME: Record<string, string> = { "4k": "4K", "1080": "1080p", "720": "720p", "480": "480p", sd: "SD" };
  /** "Movies · 4K · added 3 days ago" (for cards). */
  const libLine = (it: LibItem) =>
    [
      it.library,
      it.kind === "movie" && it.resolution ? (RES_NAME[it.resolution] ?? it.resolution) : "",
      it.kind === "show" && it.seasons ? `${it.seasons} season${it.seasons === 1 ? "" : "s"}${it.episodes ? `, ${it.episodes} episodes` : ""}` : "",
      it.addedAt ? `added ${ts(it.addedAt)}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
  const arrPoster = (x: Json | undefined) => {
    const img = ((x?.images ?? []) as Json[]).find((i) => i.coverType === "poster");
    const url = img?.remoteUrl ?? img?.url;
    return typeof url === "string" && /^https:\/\//.test(url) ? url : undefined;
  };

  const needSeerrOrArr = () => {
    if (!seerr && !radarr && !sonarr) throw new ToolError("No Seerr, Radarr or Sonarr is set up for the bot.");
  };

  async function allSeries(): Promise<Json[]> {
    if (!sonarr) return [];
    if (!libraryCache || Date.now() - libraryCache.at > 60_000) libraryCache = { at: Date.now(), series: await sonarr.call<Json[]>(`/series`) };
    return libraryCache.series;
  }

  async function resolve(raw: unknown): Promise<Resolved> {
    needSeerrOrArr();
    const r = parseRef(raw);
    const ref = refOf(r.kind, r.tmdbId)!;
    const seerrDetails = seerr ? await seerr.details(r.kind === "movie" ? "movie" : "tv", r.tmdbId).catch(() => undefined) : undefined;
    let movie: Json | undefined;
    let series: Json | undefined;
    if (r.kind === "movie" && radarr) movie = (await radarr.call<Json[]>(`/movie`, { query: { tmdbId: r.tmdbId } }))[0];
    if (r.kind === "show" && sonarr) {
      const tvdbId = (seerrDetails as Json | undefined)?.externalIds?.tvdbId;
      if (tvdbId) series = (await sonarr.call<Json[]>(`/series`, { query: { tvdbId } }))[0];
      series ??= (await allSeries()).find((s) => s.tmdbId === r.tmdbId);
    }
    const sd = seerrDetails as Json | undefined;
    const yearRaw = sd?.releaseDate ?? sd?.firstAirDate;
    let title: string | undefined = sd?.title ?? sd?.name ?? movie?.title ?? series?.title;
    let year: number | undefined = movie?.year ?? series?.year ?? (yearRaw ? Number(String(yearRaw).slice(0, 4)) : undefined);
    let plex: LibItem | null | undefined;
    if (library) {
      const ids = {
        tmdbId: r.tmdbId,
        tvdbId: sd?.externalIds?.tvdbId ?? series?.tvdbId,
        imdbId: sd?.externalIds?.imdbId ?? movie?.imdbId ?? series?.imdbId,
      };
      plex = (await library.find(r.kind, ids, title, year).catch(() => undefined)) ?? null;
      title ??= plex?.title;
      year ??= plex?.year;
    }
    if (!title) throw new ToolError(`I couldn't find ${ref} anywhere. Use find_title to get the right ref.`);
    return { ref, kind: r.kind, tmdbId: r.tmdbId, title, label: year ? `${title} (${year})` : title, seerr: sd, movie, series, plex };
  }

  /** Who asked for it: Seerr requests, and people the bot is tracking it for. */
  async function requestLines(t: Resolved): Promise<string[]> {
    const out: string[] = [];
    for (const rq of ((t.seerr?.mediaInfo?.requests ?? []) as Json[]).slice(0, 3)) {
      const who = rq.requestedBy?.displayName ?? rq.requestedBy?.username ?? "someone";
      const seasons = Array.isArray(rq.seasons) && rq.seasons.length ? ` (seasons ${rq.seasons.map((s: Json) => s.seasonNumber).join(", ")})` : "";
      out.push(`• Seerr request #${rq.id} by ${who}${seasons}, ${ago(rq.createdAt)} · ${REQUEST_STATUS[rq.status] ?? `status ${rq.status}`}`);
    }
    const tracked: TrackedRequest[] = d.store.findPending({ kind: t.kind === "movie" ? "movie" : "tv", tmdbId: t.tmdbId });
    if (tracked.length) {
      const names = await Promise.all(tracked.map((r) => (d.name ? d.name(r.discordUserId) : Promise.resolve(r.discordUserId))));
      out.push(`• The bot is keeping a live tracker for: ${names.join(", ")}`);
    }
    return out;
  }

  // ---- title_status ------------------------------------------------------------

  /** Is it on Plex? From Plex itself when the bot has Plex, otherwise Seerr's view. */
  function onPlex(t: Resolved): boolean {
    if (t.plex !== undefined) return t.plex !== null;
    const st = t.seerr?.mediaInfo?.status as number | undefined;
    return st === MediaStatus.AVAILABLE || st === MediaStatus.PARTIALLY_AVAILABLE;
  }

  async function plexLines(t: Resolved, season?: number): Promise<string[]> {
    const seerrStatus = t.seerr?.mediaInfo?.status as number | undefined;
    if (t.plex === undefined) {
      const fromArr = t.movie?.hasFile ? "downloaded" : t.kind === "movie" ? "not on Plex" : "unknown";
      return [
        `Plex: ${seerrStatus ? (SEERR_STATUS[seerrStatus] ?? "not on Plex") : fromArr} (Seerr's view: Plex isn't connected to the bot, so I can't check its library)`,
      ];
    }
    if (!t.plex) {
      const seerrSays = seerrStatus === MediaStatus.AVAILABLE || seerrStatus === MediaStatus.PARTIALLY_AVAILABLE;
      return [
        `Plex: ❌ not in Plex's library (checked by ID and title against ${library!.summary()})${
          seerrSays
            ? `. Seerr thinks it's on Plex, so it may have been removed, or Plex matched the file to a different title: library_search ${args({ query: t.title })} to look by name.`
            : ""
        }`,
      ];
    }
    const out = [`Plex: ${describeItem(t.plex, (x) => ago(x)).replace(/^.*?✅ /, "✅ ")}`];
    if (t.kind === "show") {
      const seasons = (await library!.seasons(t.plex).catch(() => [])).filter((x) => x.season > 0);
      if (seasons.length) {
        out.push(`On Plex by season: ${seasons.map((x) => `S${x.season} ${x.episodes} ep${x.episodes === 1 ? "" : "s"}`).join(", ")}`);
        if (season !== undefined && !seasons.some((x) => x.season === season)) out.push(`Season ${season}: not on Plex.`);
      }
    }
    return out;
  }

  /** The start of a title card: poster, link, and where it stands on Plex and in requests. */
  async function cardBits(t: Resolved, have: boolean, reqs: string[], ctx: ToolCtx): Promise<TitleBits> {
    const plexLines: string[] = [];
    if (t.plex) plexLines.push(`✅ **On Plex** · ${libLine(t.plex)}`);
    else if (t.plex === null) plexLines.push("❌ **Not on Plex**");
    else plexLines.push(have ? "✅ **On Plex**" : "**Not on Plex yet**");
    if (t.kind === "show" && t.plex) {
      const seasons = (await library!.seasons(t.plex).catch(() => [])).filter((x) => x.season > 0);
      if (seasons.length) plexLines.push(`-# On Plex: ${seasons.map((x) => `S${x.season} · ${x.episodes} ep${x.episodes === 1 ? "" : "s"}`).join(" · ")}`);
    }
    const requestLines = reqs.map((r) =>
      r
        .replace(/^• Seerr request #\d+ by ([^,]+), (.+?) · (.+)$/, "📨 Requested by $1 $2 · $3")
        .replace(/^• The bot is keeping a live tracker for: (.+)$/, "📬 Live tracker for $1"),
    );
    return {
      kind: t.kind,
      tmdbId: t.tmdbId,
      label: t.label,
      poster: posterUrl(t.seerr?.posterPath) ?? arrPoster(t.movie ?? t.series),
      url: seerr?.webUrl(t.kind === "movie" ? "movie" : "tv", t.tmdbId),
      onPlex: have,
      plexLines,
      requestLines,
      downloads: [],
      diagnosis: [],
      canRequest: Boolean(seerr) && !have && !reqs.length,
      canFollow: Boolean(seerr) && !have && reqs.length > 0,
      plexUrl: ctx.web ? await plexLink(t.plex) : undefined,
    };
  }
  /** A diagnosis for people (the model's version names the apps). */
  const plain = (diag: string[]) =>
    diag.map((x) => x.replace(/\b(Radarr|Sonarr)\b/g, "the server").replace(/\(not monitored\)/g, "(it's switched off for this one)"));
  const withCard = async (text: string, ctx: ToolCtx, bits: () => Promise<TitleBits>): Promise<string | ToolOutput> => {
    if (!ctx.web) return text;
    const b = await bits();
    return { text, card: titleCard(b), ...(b.downloads.length ? { live: { poll: 8000 } } : {}) };
  };

  async function movieStatus(t: Resolved, ctx: ToolCtx): Promise<string | ToolOutput> {
    const lines: string[] = [`${t.label} · movie · ref ${t.ref}`];
    const diag: string[] = [];
    const next: string[] = [];
    const have = onPlex(t);
    lines.push(...(await plexLines(t)));
    const reqs = await requestLines(t);
    const card = { downloads: [] as TitleBits["downloads"], search: false, footer: undefined as string | undefined };
    lines.push(
      reqs.length ? `Requests:\n${reqs.join("\n")}` : seerr ? "Requests: nobody has asked for it." : "Requests: unknown (Seerr isn't connected to the bot).",
    );
    const m = t.movie;
    if (!radarr) lines.push("Radarr: not connected to the bot.");
    else if (!m) {
      lines.push("Radarr: not in Radarr.");
      if (have) diag.push("It's on Plex (added outside Radarr).");
      else if (!reqs.length && seerr) {
        diag.push("Nobody has asked for it yet.");
        next.push(`request_movie ${args({ query: t.title })}: ask for it (shows the usual request card).`);
      } else diag.push("It was requested but never reached Radarr. An admin should check Seerr's Radarr connection.");
    } else {
      const release = [
        m.inCinemas && `in cinemas ${day(m.inCinemas)}`,
        m.digitalRelease && `digital ${day(m.digitalRelease)}`,
        m.physicalRelease && `disc ${day(m.physicalRelease)}`,
      ]
        .filter(Boolean)
        .join(", ");
      lines.push(
        `Radarr: in Radarr (id ${m.id}) · ${m.monitored === false ? "NOT monitored" : "monitored"} · ${m.isAvailable === false ? "not out at home yet" : "out"}${release ? ` (${release})` : ""}`,
      );
      if (m.hasFile && m.movieFile) {
        const f = m.movieFile;
        lines.push(`File: ${quality(f.quality)}, ${gb(f.size)}${f.sceneName || f.relativePath ? `, "${f.sceneName ?? f.relativePath}"` : ""}`);
      } else lines.push("File: none yet.");
      const [queue, history] = await Promise.all([
        radarr.call<Json[]>(`/queue/details`, { query: { movieId: m.id } }),
        radarr.call<Json[]>(`/history/movie`, { query: { movieId: m.id } }),
      ]);
      lines.push(queue.length ? `Download queue:\n${queue.map((q) => queueLine(q, t.label)).join("\n")}` : "Download queue: nothing downloading.");
      card.downloads = queue.map((q) => ({
        what: t.label,
        progress: pct(Number(q.size ?? 0), Number(q.sizeleft ?? 0)),
        eta: q.estimatedCompletionTime ? ago(q.estimatedCompletionTime) : undefined,
        stuck: stuckReason(q),
        queueId: q.id,
      }));
      if (m.isAvailable === false && !m.hasFile) card.footer = m.digitalRelease ? `Comes out at home ${day(m.digitalRelease)}` : "Not out at home yet";
      const hist = historyLines(history, 6);
      lines.push(hist.length ? `History (newest first):\n${hist.join("\n")}` : "History: nothing yet (it has never grabbed a copy).");

      const stuck = queue.find((q) => stuckReason(q));
      if (m.hasFile) {
        diag.push(have ? "It's downloaded and on Plex." : "It's downloaded; Plex should show it after its next library scan.");
        next.push("If the copy is bad (glitches, audio, wrong movie): redownload_start, which shows a replacement first.");
      } else if (have && t.plex) {
        diag.push("It's on Plex, from a copy Radarr doesn't manage. Nothing to do.");
      } else if (stuck) {
        diag.push(`The download is stuck: ${stuckReason(stuck)}.`);
        next.push(`retry_download ${args({ ref: t.ref, queue_id: stuck.id })}: drop this copy, block it, and look for another.`);
      } else if (queue.length) {
        const q = queue[0]!;
        diag.push(
          `It's downloading: ${pct(q.size, q.sizeleft)}%${q.estimatedCompletionTime ? `, done ${ago(q.estimatedCompletionTime)}` : ""}. Nothing to do.`,
        );
      } else if (m.monitored === false) {
        diag.push("Radarr isn't watching for it (not monitored), so it won't download.");
        next.push(
          ctx.admin
            ? `set_monitored ${args({ ref: t.ref, monitored: true })}, then search_again ${args({ ref: t.ref })}.`
            : "Only an admin can turn monitoring on: suggest /report, or tell them an admin needs to look.",
        );
      } else if (m.isAvailable === false) {
        diag.push(
          `It isn't out to watch at home yet${m.digitalRelease ? ` (digital release ${day(m.digitalRelease)})` : ""}. It downloads by itself once it's out.`,
        );
      } else {
        const lastFail = history.filter((h) => h.eventType === "downloadFailed").sort((a, b) => Date.parse(b.date) - Date.parse(a.date))[0];
        diag.push(lastFail ? `The last copy failed (${ago(lastFail.date)}) and nothing new has been found since.` : "No copy has been found yet.");
        next.push(`search_again ${args({ ref: t.ref })}: look for a copy now.`);
        card.search = true;
        if (ctx.admin) next.push(`list_releases ${args({ ref: t.ref })}: see every copy out there, and why each was skipped.`);
      }
    }
    if (!radarr && !have) diag.push("I can't see Radarr (it isn't connected to the bot).");
    if (!radarr && have) diag.push("It's on Plex.");
    return withCard(finish(lines, diag, next), ctx, async () => ({
      ...(await cardBits(t, have, reqs, ctx)),
      canRequest: Boolean(seerr) && !have && !reqs.length && !t.movie,
      downloads: card.downloads,
      diagnosis: plain(diag),
      searchSeason: card.search ? "all" : undefined,
      appLine: card.footer,
    }));
  }

  async function showStatus(t: Resolved, ctx: ToolCtx, season?: number): Promise<string | ToolOutput> {
    const lines: string[] = [`${t.label} · show · ref ${t.ref}`];
    const diag: string[] = [];
    const next: string[] = [];
    const have = onPlex(t);
    lines.push(...(await plexLines(t, season)));
    const reqs = await requestLines(t);
    const card = {
      downloads: [] as TitleBits["downloads"],
      seasons: [] as string[],
      search: undefined as number | undefined,
      footer: undefined as string | undefined,
    };
    lines.push(
      reqs.length ? `Requests:\n${reqs.join("\n")}` : seerr ? "Requests: nobody has asked for it." : "Requests: unknown (Seerr isn't connected to the bot).",
    );
    const s = t.series;
    if (!sonarr) lines.push("Sonarr: not connected to the bot.");
    else if (!s) {
      lines.push("Sonarr: not in Sonarr.");
      if (have) diag.push("It's on Plex (added outside Sonarr), so Sonarr won't fetch new episodes for it.");
      else if (!reqs.length && seerr) {
        diag.push("Nobody has asked for it yet.");
        next.push(`request_series ${args({ query: t.title })}: ask for it (shows the usual request card).`);
      } else diag.push("It was requested but never reached Sonarr. An admin should check Seerr's Sonarr connection.");
    } else {
      const [episodes, queue, history] = await Promise.all([
        sonarr.call<Json[]>(`/episode`, { query: { seriesId: s.id } }),
        sonarr.call<Json[]>(`/queue/details`, { query: { seriesId: s.id, includeEpisode: true } }),
        sonarr.call<Json[]>(`/history/series`, { query: { seriesId: s.id } }),
      ]);
      const now = Date.now();
      const byId = new Map(episodes.map((e) => [e.id, e]));
      const aired = (e: Json) => e.airDateUtc && Date.parse(e.airDateUtc) <= now;
      const queuedIds = new Set(queue.map((q) => q.episodeId));
      const seasonMonitored = new Map(((s.seasons ?? []) as Json[]).map((x) => [x.seasonNumber, x.monitored !== false]));
      lines.push(`Sonarr: in Sonarr (id ${s.id}) · ${s.monitored === false ? "NOT monitored" : "monitored"} · ${s.status ?? "?"}`);
      const numbers = [...new Set(episodes.filter((e) => e.seasonNumber > 0).map((e) => e.seasonNumber as number))].sort((a, b) => a - b);
      const seasonLines: string[] = [];
      const missingBySeason = new Map<number, Json[]>();
      for (const n of numbers) {
        const eps = episodes.filter((e) => e.seasonNumber === n);
        const out = eps.filter(aired);
        const have = out.filter((e) => e.hasFile).length;
        const missing = out.filter((e) => !e.hasFile);
        const upcoming = eps.filter((e) => !aired(e)).sort((a, b) => Date.parse(a.airDateUtc ?? "9999") - Date.parse(b.airDateUtc ?? "9999"));
        missingBySeason.set(n, missing);
        const mon = seasonMonitored.get(n) === false ? " · season NOT monitored" : "";
        const dl = missing.filter((e) => queuedIds.has(e.id)).length;
        const parts = [
          `${have}/${out.length} aired episodes downloaded`,
          dl ? `${dl} downloading` : "",
          upcoming.length
            ? `${upcoming.length} still to air${upcoming[0]?.airDateUtc ? ` (next ${ep(n, upcoming[0].episodeNumber)} ${ago(upcoming[0].airDateUtc)})` : ""}`
            : "",
        ].filter(Boolean);
        seasonLines.push(`• Season ${n}: ${parts.join(", ")}${mon}`);
        const next1 = upcoming[0]?.airDateUtc ? ` · next ${ts(Date.parse(upcoming[0].airDateUtc))}` : "";
        card.seasons.push(
          out.length === 0
            ? `S${n} · starts ${upcoming[0]?.airDateUtc ? ts(Date.parse(upcoming[0].airDateUtc)) : "later"}`
            : `S${n} · ${have}/${out.length}${have === out.length ? " ✅" : ""}${dl ? ` · ${dl} downloading` : ""}${missing.length - dl > 0 ? ` · ${missing.length - dl} missing` : ""}${next1}`,
        );
        if (season === n && missing.length)
          seasonLines.push(`  Missing: ${missing.map((e) => `${ep(n, e.episodeNumber)}${queuedIds.has(e.id) ? " (downloading)" : ""}`).join(", ")}`);
      }
      lines.push(seasonLines.length ? `Seasons:\n${seasonLines.join("\n")}` : "Seasons: Sonarr has no episodes listed yet.");
      const label = (q: Json) => {
        const e = byId.get(q.episodeId) ?? q.episode;
        return e ? `${t.title} ${ep(e.seasonNumber, e.episodeNumber)}` : t.title;
      };
      // One line per download (a season pack shows up once per episode).
      const perDownload = [...new Map(queue.map((q) => [q.downloadId ?? q.id, q])).values()];
      lines.push(
        perDownload.length
          ? `Download queue:\n${perDownload
              .slice(0, 8)
              .map((q) => queueLine(q, label(q)))
              .join("\n")}`
          : "Download queue: nothing downloading.",
      );
      card.downloads = perDownload.map((q) => ({
        what: label(q),
        progress: pct(Number(q.size ?? 0), Number(q.sizeleft ?? 0)),
        eta: q.estimatedCompletionTime ? ago(q.estimatedCompletionTime) : undefined,
        stuck: stuckReason(q),
        queueId: q.id,
      }));
      card.footer = s.status === "ended" ? "Ended" : s.status === "continuing" ? "Still airing" : undefined;
      const hist = historyLines(season ? history.filter((h) => byId.get(h.episodeId)?.seasonNumber === season) : history, 6, (h) => {
        const e = byId.get(h.episodeId);
        return e ? ep(e.seasonNumber, e.episodeNumber) : "";
      });
      lines.push(hist.length ? `History (newest first):\n${hist.join("\n")}` : "History: nothing yet.");

      const stuck = perDownload.find((q) => stuckReason(q));
      const wanted = [...missingBySeason.entries()].filter(([n, eps]) => (season === undefined || season === n) && eps.some((e) => !queuedIds.has(e.id)));
      if (stuck) {
        diag.push(`A download is stuck (${label(stuck)}): ${stuckReason(stuck)}.`);
        next.push(`retry_download ${args({ ref: t.ref, queue_id: stuck.id })}: drop this copy, block it, and look for another.`);
      }
      if (perDownload.length && !stuck) diag.push(`${perDownload.length} download${perDownload.length === 1 ? " is" : "s are"} running.`);
      if (s.monitored === false) {
        diag.push("Sonarr isn't watching this show (not monitored), so nothing new downloads.");
        if (ctx.admin) next.push(`set_monitored ${args({ ref: t.ref, monitored: true })}`);
      }
      for (const [n, eps] of wanted) {
        const notQueued = eps.filter((e) => !queuedIds.has(e.id));
        const unmonitored = seasonMonitored.get(n) === false;
        diag.push(
          `Season ${n}: ${notQueued.length} aired episode${notQueued.length === 1 ? "" : "s"} missing and not downloading${unmonitored ? " (the season isn't monitored)" : ""}.`,
        );
        if (unmonitored && ctx.admin)
          next.push(`set_monitored ${args({ ref: t.ref, season: n, monitored: true })}, then search_again ${args({ ref: t.ref, season: n })}.`);
        else if (!unmonitored) {
          card.search ??= n;
          next.push(`search_again ${args({ ref: t.ref, season: n })}: look for the missing season ${n} episodes now.`);
          next.push(`Or missing ${args({ title: t.title, season: n })}: the bot's /missing, the same search plus a live tracker for them.`);
        }
        if (ctx.admin && !unmonitored) next.push(`list_releases ${args({ ref: t.ref, season: n })}: see every copy out there, and why each was skipped.`);
      }
      if (!wanted.length && !stuck && !perDownload.length) {
        const all = numbers.every((n) => (missingBySeason.get(n) ?? []).length === 0);
        diag.push(all ? "Every aired episode is downloaded." : "Nothing missing in that season.");
        if (all) next.push("If an episode is bad (glitches, audio, wrong episode): redownload_start.");
      }
      if (season !== undefined && !numbers.includes(season)) diag.push(`Sonarr doesn't list a season ${season}.`);
    }
    if (!sonarr) diag.push(have ? "It's on Plex." : "I can't see Sonarr (it isn't connected to the bot).");
    return withCard(finish(lines, diag, next), ctx, async () => ({
      ...(await cardBits(t, have, reqs, ctx)),
      canRequest: Boolean(seerr) && !have && !reqs.length && !t.series,
      downloads: card.downloads,
      seasons: card.seasons,
      diagnosis: plain(diag),
      searchSeason: card.search,
      appLine: card.footer,
    }));
  }

  function finish(lines: string[], diag: string[], next: string[]): string {
    if (diag.length) lines.push(`Diagnosis: ${diag.join(" ")}`);
    if (next.length) lines.push(`Next:\n${next.map((n) => `• ${n}`).join("\n")}`);
    else lines.push("Next: nothing needed.");
    return lines.join("\n");
  }

  // ---- actions -----------------------------------------------------------------

  function cooldown(ctx: ToolCtx, key: string) {
    if (ctx.admin) return;
    const last = cooldowns.get(key);
    if (last && Date.now() - last < SEARCH_COOLDOWN_MS) {
      throw new ToolError(
        `I already searched for this ${ago(last)}. Searches take a while to turn something up: check title_status in a few minutes instead of searching again.`,
      );
    }
    cooldowns.set(key, Date.now());
  }

  async function command(api: ArrApi, body: Json): Promise<void> {
    await api.call(`/command`, { method: "POST", body });
  }

  const ref = { type: "string", description: 'The title\'s ref, e.g. "movie/438631" or "show/1399" (from find_title).' };
  const seasonProp = { type: "integer", minimum: 0, description: "Shows: a season number." };

  const tools: ExtraTool[] = [
    {
      name: "find_title",
      card: true,
      description:
        'Start here for any question about a movie or show, including "do we have X?". Finds titles by name and gives each a ref (e.g. movie/438631) and its status: ✅ on Plex (checked against Plex\'s own library), requested, or not requested. Then title_status with the ref for details.',
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Title, optionally with the year." },
          type: { type: "string", enum: ["movie", "show", "any"], description: "Narrow to movies or shows." },
        },
        required: ["query"],
      },
      async run(a, ctx) {
        if (!library) needSeerrOrArr();
        const raw = String(a.query ?? "").trim();
        if (!raw) throw new ToolError("Give me a title to look for.");
        const { query, season } = cleanQuery(raw);
        const want = a.type === "movie" || a.type === "show" ? a.type : "any";
        const kindFilter = want === "any" ? undefined : want;
        const rows: string[] = [];
        const cards: FindRow[] = [];
        const shown = new Set<LibItem>();
        // Plex first: what's actually in the library, matched forgivingly.
        const lib = library ? await library.search(query, kindFilter).catch(() => undefined) : undefined;
        const strong = (lib?.matches ?? []).filter((m) => m.score >= 0.75);

        const status = async (
          kind: "movie" | "show",
          tmdbId: number,
          title: string,
          year: number | undefined,
          seerrStatus?: number,
        ): Promise<{ text: string; row: Pick<FindRow, "status" | "plexLine" | "plexUrl"> }> => {
          const fromSeerr = (): FindRow["status"] =>
            seerrStatus === MediaStatus.AVAILABLE
              ? "plex"
              : seerrStatus === MediaStatus.PARTIALLY_AVAILABLE
                ? "partial"
                : seerrStatus === MediaStatus.PROCESSING
                  ? "requested"
                  : seerrStatus === MediaStatus.PENDING
                    ? "pending"
                    : seerrStatus === MediaStatus.DELETED
                      ? "deleted"
                      : seerrStatus === MediaStatus.BLOCKLISTED
                        ? "blocked"
                        : "none";
          if (library) {
            const item = await library.find(kind, { tmdbId }, title, year).catch(() => undefined);
            if (item) {
              shown.add(item);
              return {
                text: describeItem(item, (x) => ago(x)).replace(/^.*?✅ /, "✅ "),
                row: { status: "plex", plexLine: libLine(item), plexUrl: ctx.web ? await plexLink(item) : undefined },
              };
            }
            const was =
              seerrStatus === MediaStatus.AVAILABLE || seerrStatus === MediaStatus.PARTIALLY_AVAILABLE
                ? " (Seerr thinks it's on Plex, but Plex's library doesn't have it)"
                : "";
            const req = seerrStatus && !was ? SEERR_STATUS[seerrStatus] : undefined;
            const st = fromSeerr();
            return {
              text: `not on Plex${was}${req && seerrStatus !== MediaStatus.DELETED ? `; ${req}` : seerrStatus === MediaStatus.DELETED ? "; it was deleted" : ""}`,
              row: { status: st === "plex" || st === "partial" ? "none" : st },
            };
          }
          return { text: seerrStatus ? (SEERR_STATUS[seerrStatus] ?? "not requested") : "not requested", row: { status: fromSeerr() } };
        };

        if (seerr) {
          for (const r of (await seerr.search(query)).filter((x) => x.mediaType === "movie" || x.mediaType === "tv")) {
            const kind = r.mediaType === "movie" ? "movie" : "show";
            if (want !== "any" && want !== kind) continue;
            const y = (r.releaseDate ?? r.firstAirDate ?? "").slice(0, 4);
            const title = r.title ?? r.name ?? "";
            const st = await status(kind, r.id, title, y ? Number(y) : undefined, r.mediaInfo?.status);
            rows.push(`${rows.length + 1}. ${title}${y ? ` (${y})` : ""} · ${kind} · ref ${kind}/${r.id} · ${st.text}`);
            cards.push({
              kind,
              tmdbId: r.id,
              title,
              year: y ? Number(y) : undefined,
              poster: posterUrl((r as Json).posterPath),
              url: seerr.webUrl(r.mediaType === "movie" ? "movie" : "tv", r.id),
              overview: (r as Json).overview,
              ...st.row,
            });
            if (rows.length >= 6) break;
          }
        } else {
          if (radarr && want !== "show") {
            for (const m of (await radarr.call<Json[]>(`/movie/lookup`, { query: { term: query } })).slice(0, 4)) {
              if (!m.tmdbId) continue;
              const st = library
                ? await status("movie", m.tmdbId, m.title, m.year)
                : {
                    text: m.id ? (m.hasFile ? "downloaded" : "in Radarr") : "not requested",
                    row: { status: (m.id ? (m.hasFile ? "plex" : "requested") : "none") as FindRow["status"] },
                  };
              rows.push(`${rows.length + 1}. ${m.title} (${m.year}) · movie · ref movie/${m.tmdbId} · ${st.text}`);
              cards.push({ kind: "movie", tmdbId: m.tmdbId, title: m.title, year: m.year, poster: arrPoster(m), overview: m.overview, ...st.row });
            }
          }
          if (sonarr && want !== "movie") {
            for (const x of (await sonarr.call<Json[]>(`/series/lookup`, { query: { term: query } })).slice(0, 4)) {
              if (!x.tmdbId) continue;
              const st = library
                ? await status("show", x.tmdbId, x.title, x.year)
                : { text: x.id ? "in Sonarr" : "not requested", row: { status: (x.id ? "requested" : "none") as FindRow["status"] } };
              rows.push(`${rows.length + 1}. ${x.title} (${x.year}) · show · ref show/${x.tmdbId} · ${st.text}`);
              cards.push({ kind: "show", tmdbId: x.tmdbId, title: x.title, year: x.year, poster: arrPoster(x), overview: x.overview, ...st.row });
            }
          }
        }
        // On Plex but not among the search results above (another spelling, a foreign title, a different year).
        const extra = strong.filter((m) => !shown.has(m.item)).slice(0, 4);
        const out: string[] = [];
        if (rows.length) out.push(`Matches for "${query}":`, ...rows);
        if (extra.length)
          out.push(`${rows.length ? "Also on Plex" : `On Plex, matching "${query}"`}:`, ...extra.map((m) => `• ${describeItem(m.item, (x) => ago(x))}`));
        if (!out.length) {
          return `Nothing matched "${query}"${library ? `, and it isn't on Plex (checked ${library.summary()}, plus Plex's own search)` : ""}. Try another spelling, fewer words, or the year.`;
        }
        if (library) out.push(`(Plex statuses come from Plex's library itself: ${library.summary()}.)`);
        if (season !== undefined)
          out.push(`You asked about season ${season}: title_status ${args({ ref: "<ref>", season })} shows which of its episodes are on Plex.`);
        out.push(`Next: title_status ${args({ ref: "<ref>" })} for the full picture. To ask for something new: request_movie or request_series.`);
        const text = out.join("\n");
        if (!ctx.web) return text;
        const also: FindRow[] = await Promise.all(
          extra
            .filter((m) => m.item.tmdbId)
            .map(async (m) => ({
              kind: m.item.kind,
              tmdbId: m.item.tmdbId!,
              title: m.item.title,
              year: m.item.year,
              status: "plex" as const,
              plexLine: libLine(m.item),
              plexUrl: await plexLink(m.item),
            })),
        );
        return { text, card: findCard(query, cards, also, Boolean(seerr)) };
      },
    },
    {
      name: "library_search",
      card: true,
      description:
        'Search what\'s on Plex right now, by title (forgiving: typos, missing "The", "Part 2" vs "Part II", with or without the year). Use it before ever saying we don\'t have something, and to browse the library. Returns each match with its ref, library, quality, seasons/episodes and when it was added.',
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "A title or part of one, optionally with the year." },
          type: { type: "string", enum: ["movie", "show", "any"] },
        },
        required: ["query"],
      },
      async run(a, ctx) {
        if (!library) throw new ToolError("Plex isn't connected to the bot, so I can't search its library. Use find_title (Seerr's view) instead.");
        const raw = String(a.query ?? "").trim();
        if (!raw) throw new ToolError("Give me a title to look for.");
        const { query, season } = cleanQuery(raw);
        const kind = a.type === "movie" || a.type === "show" ? a.type : undefined;
        const { matches, checked } = await library.search(query, kind);
        if (!matches.length) {
          const text = `Not on Plex: nothing matches "${query}" (checked ${checked} just now, plus Plex's own search).\nNext: find_title ${args({ query })} to see whether it's requested or can be requested.`;
          return ctx.web ? { text, card: libraryCard("", [], `Checked ${checked}, plus Plex's own search.`, undefined, query) } : text;
        }
        const best = matches[0]!;
        const sure = best.score >= 0.9 ? "exact" : best.score >= 0.75 ? "close" : "loose";
        const lines = matches.map(
          (m, k) => `${k + 1}. ${describeItem(m.item, (x) => ago(x))}${m.score < 0.75 ? " · (loose match: check it's the one they mean)" : ""}`,
        );
        const head = sure === "loose" ? `No exact match for "${query}" on Plex. Closest titles:` : `On Plex, matching "${query}":`;
        const name = `${best.item.title}${best.item.year ? ` (${best.item.year})` : ""}`;
        const tail =
          sure === "loose"
            ? `None of these is an exact match. If none is what they meant, it isn't on Plex: find_title ${args({ query })} to check requests.`
            : sure === "close"
              ? `Closest: ${name}, not an exact title match. Make sure it's the one they mean (another year, sequel or version is a different title).`
              : `Best match: ${name} is on Plex.`;
        const extra =
          season !== undefined
            ? `\nFor season ${season}: title_status ${args({ ref: best.item.tmdbId ? `${best.item.kind}/${best.item.tmdbId}` : "<ref>", season })}.`
            : "";
        const text = `${head}\n${lines.join("\n")}\n${tail} (Checked ${checked}.)${extra}`;
        if (!ctx.web) return text;
        const shown = matches.slice(0, 6);
        const { files, poster } = await plexPosters(shown.map((m) => m.item));
        const cardRows: LibRow[] = await Promise.all(
          shown.map(async (m) => ({
            kind: m.item.kind,
            title: m.item.title,
            year: m.item.year,
            tmdbId: m.item.tmdbId,
            line: `✅ **On Plex** · ${libLine(m.item)}`,
            poster: poster.get(m.item),
            plexUrl: await plexLink(m.item),
            loose: m.score < 0.75,
          })),
        );
        const heading = sure === "loose" ? `📚 No exact match for **${query}** on Plex. Closest:` : `📚 On Plex, matching **${query}**`;
        return { text, card: libraryCard(heading, cardRows, `Checked ${checked}.`, files, query) };
      },
    },
    {
      name: "what_to_watch",
      card: true,
      description:
        'Suggests something to watch from what\'s on Plex. Use it for "what should I watch?", "something funny", "a short movie", "a show like Severance". Give the mood or genre in their words, a time limit, movie or show, or a title they liked.',
      inputSchema: {
        type: "object",
        properties: {
          mood: { type: "string", description: 'In their words, e.g. "funny", "scary", "something light", "mind-bending", "for the kids".' },
          genre: { type: "string", description: "Genres, e.g. comedy, sci-fi." },
          type: { type: "string", enum: ["movie", "show", "any"] },
          max_minutes: { type: "integer", minimum: 10, description: "Longest running time (for shows: an episode)." },
          like: { type: "string", description: "A title they liked; picks share its genres." },
          exclude: { type: "array", items: { type: "string" }, description: 'Already suggested ("Title (Year)"), for more picks.' },
        },
      },
      async run(a, ctx) {
        if (!library) throw new ToolError("Plex isn't connected to the bot, so I can't see the library.");
        const items = await library.all();
        const q: WatchQuery = {
          kind: a.type === "movie" || a.type === "show" ? a.type : undefined,
          mood: a.mood ? String(a.mood).slice(0, 60) : undefined,
          genre: a.genre ? String(a.genre).slice(0, 60) : undefined,
          maxMinutes: Number(a.max_minutes) || undefined,
          exclude: Array.isArray(a.exclude) ? a.exclude.map(String) : undefined,
        };
        if (a.like) {
          const m = (await library.search(String(a.like))).matches[0];
          if (m && m.score >= 0.75) q.like = m.item;
        }
        const picks = pickToWatch(items, q);
        const what = describeQuery(q);
        const line = (i: (typeof picks)[number]["item"]) =>
          [i.rating ? `⭐ ${i.rating.toFixed(1)}` : "", runtime(i.duration), (i.genres ?? []).slice(0, 3).join(", "), i.contentRating ?? ""]
            .filter(Boolean)
            .join(" · ");
        const text = picks.length
          ? `Picks from Plex${what ? ` (${what})` : ""}${a.like && !q.like ? ` (I couldn't find "${a.like}" on Plex, so these aren't based on it)` : ""}:\n${picks
              .map(
                (p, k) =>
                  `${k + 1}. ${labelOf(p.item)} · ${p.item.kind}${p.item.tmdbId ? ` · ref ${p.item.kind}/${p.item.tmdbId}` : ""} · ${line(p.item)}${p.item.summary ? ` · ${p.item.summary.slice(0, 140)}` : ""}`,
              )
              .join("\n")}\nFor more: what_to_watch again with exclude set to these.`
          : `Nothing on Plex fits all of that${what ? ` (${what})` : ""}. Try fewer conditions.`;
        if (!ctx.web) return text;
        const { files, poster } = await plexPosters(picks.map((p) => p.item));
        const rowsOut: WatchRow[] = await Promise.all(
          picks.map(async (p) => ({
            kind: p.item.kind,
            title: p.item.title,
            year: p.item.year,
            tmdbId: p.item.tmdbId,
            line: line(p.item),
            summary: p.item.summary,
            poster: poster.get(p.item),
            plexUrl: await plexLink(p.item),
          })),
        );
        // "Something else": the same question again (the shown picks are left out when it's tapped).
        const again =
          `aiw:watch:${Buffer.from(JSON.stringify({ t: q.kind, m: q.mood?.slice(0, 20), g: q.genre?.slice(0, 20), x: q.maxMinutes, l: q.like ? labelOf(q.like).slice(0, 24) : undefined })).toString("base64url")}`.slice(
            0,
            100,
          );
        return { text, card: watchCard(`🍿 **Something to watch**${what ? ` · ${what}` : ""}`, rowsOut, again, files) };
      },
    },
    {
      name: "recently_added",
      card: true,
      description: "The newest movies and shows on Plex, newest first.",
      inputSchema: {
        type: "object",
        properties: {
          type: { type: "string", enum: ["movie", "show", "any"] },
          limit: { type: "integer", minimum: 1, maximum: 30, description: "How many (default 15)." },
        },
      },
      async run(a, ctx) {
        if (!library) throw new ToolError("Plex isn't connected to the bot. recent_activity shows what Radarr/Sonarr imported instead.");
        const kind = a.type === "movie" || a.type === "show" ? a.type : undefined;
        const items = await library.recent(kind, Math.min(30, Math.max(1, Number(a.limit) || 15)));
        if (!items.length) return "Nothing on Plex yet.";
        const text = `Newest on Plex:\n${items.map((i, k) => `${k + 1}. ${describeItem(i, (x) => ago(x))}`).join("\n")}\n(For new episodes of shows already on Plex: recent_activity.)`;
        if (!ctx.web) return text;
        const shown = items.slice(0, 8);
        const { files, poster } = await plexPosters(shown);
        const cardRows: LibRow[] = await Promise.all(
          shown.map(async (i) => ({
            kind: i.kind,
            title: i.title,
            year: i.year,
            tmdbId: i.tmdbId,
            line: libLine(i),
            poster: poster.get(i),
            plexUrl: await plexLink(i),
          })),
        );
        return { text, card: libraryCard(`🆕 **Newest on Plex**${items.length > 8 ? ` (latest 8 of ${items.length})` : ""}`, cardRows, "", files) };
      },
    },
    {
      name: "title_status",
      card: true,
      description:
        "Everything about one title, given its ref: on Plex or not, who requested it, Radarr/Sonarr state (monitored, release dates, files, per-season episode counts), the download queue (with queue_id and whether it's stuck), recent history, a plain-language diagnosis, and the exact next tool calls to make. Use it for 'why isn't it here yet?', and again after acting to check the result.",
      inputSchema: {
        type: "object",
        properties: { ref, season: { ...seasonProp, description: "Shows: focus on one season (lists its missing episodes)." } },
        required: ["ref"],
      },
      async run(a, ctx) {
        const t = await resolve(a.ref);
        return t.kind === "movie" ? movieStatus(t, ctx) : showStatus(t, ctx, a.season === undefined ? undefined : Number(a.season));
      },
    },
    {
      name: "downloads",
      card: true,
      description:
        "What's in the download queue right now (movies and episodes): progress, time left, and which downloads are stuck, each with its ref and queue_id.",
      inputSchema: { type: "object", properties: {} },
      async run(_a, ctx) {
        if (!radarr && !sonarr) throw new ToolError("Neither Radarr nor Sonarr is connected to the bot.");
        const rows: string[] = [];
        const cardRows: DownloadRow[] = [];
        const row = (it: Json, kind: "movie" | "show", tmdbId: number | undefined, what: string, owner: Json | undefined) =>
          cardRows.push({
            kind,
            tmdbId,
            what,
            progress: pct(Number(it.size ?? 0), Number(it.sizeleft ?? 0)),
            eta: it.estimatedCompletionTime ? Date.parse(it.estimatedCompletionTime) : undefined,
            state: it.trackedDownloadState ?? it.status,
            stuck: stuckReason(it),
            queueId: it.id,
            poster: arrPoster(owner),
          });
        let stuck = 0;
        if (radarr) {
          const q = await radarr.call<Json>(`/queue`, { query: { page: 1, pageSize: 30, includeMovie: true } });
          for (const it of (q.records ?? []) as Json[]) {
            const m = it.movie;
            if (stuckReason(it)) stuck++;
            rows.push(`${queueLine(it, m ? `${m.title} (${m.year})` : it.title)} · ref ${refOf("movie", m?.tmdbId) ?? "?"}`);
            row(it, "movie", m?.tmdbId, m ? `${m.title} (${m.year})` : String(it.title ?? "?"), m);
          }
        }
        if (sonarr) {
          const q = await sonarr.call<Json>(`/queue`, { query: { page: 1, pageSize: 50, includeSeries: true, includeEpisode: true } });
          const groups = new Map<string, Json[]>();
          for (const it of (q.records ?? []) as Json[]) groups.set(String(it.downloadId ?? it.id), [...(groups.get(String(it.downloadId ?? it.id)) ?? []), it]);
          for (const items of groups.values()) {
            const it = items[0]!;
            const s = it.series;
            const eps = items.map((x) => x.episode).filter(Boolean);
            const what =
              eps.length > 1
                ? `${s?.title ?? "?"} S${String(eps[0].seasonNumber).padStart(2, "0")} (${eps.length} episodes)`
                : eps[0]
                  ? `${s?.title ?? "?"} ${ep(eps[0].seasonNumber, eps[0].episodeNumber)}`
                  : (s?.title ?? it.title);
            if (stuckReason(it)) stuck++;
            rows.push(`${queueLine(it, what)} · ref ${refOf("show", s?.tmdbId) ?? "?"}`);
            row(it, "show", s?.tmdbId, what, s);
          }
        }
        const text = !rows.length
          ? "Nothing is downloading right now."
          : `${rows.length} download${rows.length === 1 ? "" : "s"}${stuck ? `, ${stuck} stuck` : ""}:\n${rows.slice(0, 20).join("\n")}${stuck ? `\nNext: title_status on a stuck one, or retry_download ${args({ ref: "<ref>", queue_id: 0 })}.` : ""}`;
        if (!ctx.web) return text;
        // Live while it's open: quick while something's moving, slower otherwise.
        return { text, card: downloadsCard(cardRows), live: { poll: cardRows.some((r) => !r.stuck) ? 5000 : 30000 } };
      },
    },
    {
      name: "upcoming",
      card: true,
      description:
        "What's coming out soon: episodes airing and movies being released (in cinemas, digital, disc) for titles on the server, with refs and whether they're downloaded.",
      inputSchema: { type: "object", properties: { days: { type: "integer", minimum: 1, maximum: 30, description: "How many days ahead (default 7)." } } },
      async run(a, ctx) {
        if (!radarr && !sonarr) throw new ToolError("Neither Radarr nor Sonarr is connected to the bot.");
        const days = Math.min(30, Math.max(1, Number(a.days ?? 7) || 7));
        const cardRows: Array<{ at: number; line: string }> = [];
        const start = new Date();
        const end = new Date(Date.now() + days * 86_400_000);
        const q = { start: start.toISOString(), end: end.toISOString() };
        const rows: Array<{ at: number; text: string }> = [];
        if (sonarr) {
          for (const e of await sonarr.call<Json[]>(`/calendar`, { query: { ...q, includeSeries: true } })) {
            const at = Date.parse(e.airDateUtc);
            rows.push({
              at,
              text: `${day(e.airDateUtc)} · ${e.series?.title ?? "?"} ${ep(e.seasonNumber, e.episodeNumber)}${e.title ? ` "${e.title}"` : ""} · ref ${refOf("show", e.series?.tmdbId) ?? "?"}${e.hasFile ? " · downloaded" : ""}`,
            });
            cardRows.push({
              at,
              line: `📺 **${e.series?.title ?? "?"}** ${ep(e.seasonNumber, e.episodeNumber)}${e.title ? ` · ${e.title}` : ""} · ${ts(at, "t")}${e.hasFile ? " · ✅" : ""}`,
            });
          }
        }
        if (radarr) {
          for (const m of await radarr.call<Json[]>(`/calendar`, { query: q })) {
            for (const [key, what] of [
              ["inCinemas", "in cinemas"],
              ["digitalRelease", "digital release"],
              ["physicalRelease", "disc release"],
            ] as const) {
              const at = m[key] ? Date.parse(m[key]) : NaN;
              if (at >= start.getTime() && at <= end.getTime()) {
                rows.push({
                  at,
                  text: `${day(m[key])} · ${m.title} (${m.year}) ${what} · ref ${refOf("movie", m.tmdbId) ?? "?"}${m.hasFile ? " · downloaded" : ""}`,
                });
                cardRows.push({ at, line: `🎬 **${m.title}** (${m.year}) · ${what}${m.hasFile ? " · ✅" : ""}` });
              }
            }
          }
        }
        const text = !rows.length
          ? `Nothing on the calendar for the next ${days} days.`
          : `Coming up in the next ${days} days:\n${rows
              .sort((x, y) => x.at - y.at)
              .slice(0, 30)
              .map((r) => `• ${r.text}`)
              .join("\n")}`;
        if (!ctx.web) return text;
        const byDay = new Map<string, string[]>();
        for (const r of cardRows.sort((x, y) => x.at - y.at).slice(0, 40)) {
          const k = ts(r.at, "D");
          byDay.set(k, [...(byDay.get(k) ?? []), r.line]);
        }
        return {
          text,
          card: listCard(
            `📅 Coming up · next ${days} days`,
            [...byDay].map(([heading, lines]) => ({ heading, lines })),
            `Nothing on the calendar for the next ${days} days.`,
          ),
        };
      },
    },
    {
      name: "recent_activity",
      card: true,
      description: "What happened lately across Radarr and Sonarr: grabs, imports, failed downloads. Use problems_only to see just what went wrong.",
      inputSchema: {
        type: "object",
        properties: {
          hours: { type: "integer", minimum: 1, maximum: 168, description: "How far back (default 24)." },
          problems_only: { type: "boolean", description: "Only failures and problems." },
        },
      },
      async run(a, ctx) {
        if (!radarr && !sonarr) throw new ToolError("Neither Radarr nor Sonarr is connected to the bot.");
        const hours = Math.min(168, Math.max(1, Number(a.hours ?? 24) || 24));
        const icon: Record<string, string> = {
          grabbed: "⬇️",
          imported: "✅",
          "download failed": "❌",
          "import failed": "❌",
          "download ignored": "⏭️",
          "file deleted": "🗑️",
        };
        const cardRows: Array<{ at: number; line: string }> = [];
        const since = Date.now() - hours * 3_600_000;
        const bad = new Set(["downloadFailed", "importFailed", "downloadImportFailed", "downloadIgnored"]);
        const keep = (h: Json) => Date.parse(h.date) >= since && (!a.problems_only || bad.has(h.eventType));
        const rows: Array<{ at: number; text: string }> = [];
        const page = { page: 1, pageSize: 60, sortKey: "date", sortDirection: "descending" };
        if (radarr) {
          const h = await radarr.call<Json>(`/history`, { query: { ...page, includeMovie: true } });
          for (const x of ((h.records ?? []) as Json[]).filter(keep)) {
            const what = EVENT[x.eventType] ?? x.eventType;
            if (what) {
              rows.push({
                at: Date.parse(x.date),
                text: `${ago(x.date)} · ${what} · ${x.movie ? `${x.movie.title} (${x.movie.year})` : "?"} · ref ${refOf("movie", x.movie?.tmdbId) ?? "?"}${x.data?.message ? ` · ${String(x.data.message).slice(0, 120)}` : ""}`,
              });
              cardRows.push({
                at: Date.parse(x.date),
                line: `${icon[what] ?? "•"} **${x.movie ? `${x.movie.title} (${x.movie.year})` : "?"}** · ${what} · ${ts(Date.parse(x.date))}`,
              });
            }
          }
        }
        if (sonarr) {
          const h = await sonarr.call<Json>(`/history`, { query: { ...page, includeSeries: true, includeEpisode: true } });
          const seen = new Set<string>();
          for (const x of ((h.records ?? []) as Json[]).filter(keep)) {
            const what = EVENT[x.eventType] ?? x.eventType;
            const key = `${x.eventType}|${x.downloadId ?? x.id}`;
            if (!what || seen.has(key)) continue;
            seen.add(key);
            const e = x.episode;
            rows.push({
              at: Date.parse(x.date),
              text: `${ago(x.date)} · ${what} · ${x.series?.title ?? "?"}${e ? ` ${ep(e.seasonNumber, e.episodeNumber)}` : ""} · ref ${refOf("show", x.series?.tmdbId) ?? "?"}${x.data?.message ? ` · ${String(x.data.message).slice(0, 120)}` : ""}`,
            });
            cardRows.push({
              at: Date.parse(x.date),
              line: `${icon[what] ?? "•"} **${x.series?.title ?? "?"}**${e ? ` ${ep(e.seasonNumber, e.episodeNumber)}` : ""} · ${what} · ${ts(Date.parse(x.date))}`,
            });
          }
        }
        const none = `Nothing ${a.problems_only ? "went wrong" : "happened"} in the last ${hours} hours.`;
        const text = !rows.length
          ? none
          : `Last ${hours} hours${a.problems_only ? " (problems only)" : ""}:\n${rows
              .sort((x, y) => y.at - x.at)
              .slice(0, 25)
              .map((r) => `• ${r.text}`)
              .join("\n")}`;
        if (!ctx.web) return text;
        const lines = cardRows
          .sort((x, y) => y.at - x.at)
          .slice(0, 25)
          .map((r) => r.line);
        return {
          text,
          card: listCard(
            `🕘 ${a.problems_only ? "Problems" : "Activity"} · last ${hours} hours`,
            [{ lines }],
            none,
            a.problems_only ? CardColors.bad : CardColors.none,
          ),
        };
      },
    },
    {
      name: "search_again",
      action: true,
      description:
        "Tells Radarr or Sonarr to look for a copy right now: a movie, a show's missing episodes, one season, or one episode. Use it when title_status says nothing was found. Results take a minute or two; check title_status afterwards.",
      inputSchema: {
        type: "object",
        properties: { ref, season: seasonProp, episode: { type: "integer", minimum: 1, description: "Shows: one episode in that season." } },
        required: ["ref"],
      },
      async run(a, ctx) {
        const t = await resolve(a.ref);
        if (t.kind === "movie") {
          if (!radarr) throw new ToolError("Radarr isn't connected to the bot.");
          const m = t.movie;
          if (!m) throw new ToolError(`${t.label} isn't in Radarr. If nobody asked for it yet: request_movie ${args({ query: t.title })}.`);
          if (m.hasFile) throw new ToolError(`${t.label} is already downloaded. To replace a bad copy, use redownload_start.`);
          if (m.monitored === false && !ctx.admin)
            throw new ToolError(`${t.label} isn't monitored, so searching won't help. Only an admin can turn monitoring on.`);
          cooldown(ctx, `${t.ref}`);
          await command(radarr, { name: "MoviesSearch", movieIds: [m.id] });
          return `Started a search for ${t.label}. It takes a minute or two; then title_status ${args({ ref: t.ref })} shows whether it found a copy.`;
        }
        if (!sonarr) throw new ToolError("Sonarr isn't connected to the bot.");
        const s = t.series;
        if (!s) throw new ToolError(`${t.label} isn't in Sonarr. If nobody asked for it yet: request_series ${args({ query: t.title })}.`);
        const season = a.season === undefined ? undefined : Number(a.season);
        const episode = a.episode === undefined ? undefined : Number(a.episode);
        if (episode !== undefined && season === undefined) throw new ToolError("Give the season too when searching for one episode.");
        cooldown(ctx, `${t.ref}:${season ?? "all"}:${episode ?? "all"}`);
        let what: string;
        if (episode !== undefined) {
          const e = (await sonarr.call<Json[]>(`/episode`, { query: { seriesId: s.id, seasonNumber: season } })).find((x) => x.episodeNumber === episode);
          if (!e) throw new ToolError(`Sonarr has no ${ep(season!, episode)} for ${t.label}. title_status ${args({ ref: t.ref, season })} lists the episodes.`);
          if (e.hasFile) throw new ToolError(`${t.label} ${ep(season!, episode)} is already downloaded. To replace a bad copy, use redownload_start.`);
          await command(sonarr, { name: "EpisodeSearch", episodeIds: [e.id] });
          what = `${t.label} ${ep(season!, episode)}`;
        } else if (season !== undefined) {
          await command(sonarr, { name: "SeasonSearch", seriesId: s.id, seasonNumber: season });
          what = `the missing episodes of ${t.label} season ${season}`;
        } else {
          await command(sonarr, { name: "SeriesSearch", seriesId: s.id });
          what = `the missing episodes of ${t.label}`;
        }
        return `Started a search for ${what}. It takes a minute or two; then title_status ${args({ ref: t.ref, ...(season !== undefined ? { season } : {}) })} shows what it found.`;
      },
    },
    {
      name: "retry_download",
      action: true,
      description:
        "Fixes a stuck or failed download: removes it from the download client, blocks that release so it isn't picked again, and searches for another copy. Needs the queue_id from title_status or downloads. For members it only works on downloads that really are stuck.",
      inputSchema: {
        type: "object",
        properties: { ref, queue_id: { type: "integer", description: "From title_status or downloads." } },
        required: ["ref", "queue_id"],
      },
      async run(a, ctx) {
        const t = await resolve(a.ref);
        const api = t.kind === "movie" ? radarr : sonarr;
        const owner = t.kind === "movie" ? t.movie : t.series;
        if (!api || !owner) throw new ToolError(`${t.label} isn't in ${t.kind === "movie" ? "Radarr" : "Sonarr"}, so there's no download to retry.`);
        const queue = await api.call<Json[]>(`/queue/details`, { query: t.kind === "movie" ? { movieId: owner.id } : { seriesId: owner.id } });
        const item = queue.find((q) => q.id === Number(a.queue_id));
        if (!item)
          throw new ToolError(
            `That download (queue_id ${String(a.queue_id)}) isn't in the queue any more; it may have finished. Check title_status ${args({ ref: t.ref })}.`,
          );
        const why = stuckReason(item);
        if (!why && !ctx.admin) {
          throw new ToolError(
            `That download is going fine (${pct(item.size, item.sizeleft)}%${item.estimatedCompletionTime ? `, done ${ago(item.estimatedCompletionTime)}` : ""}), so I left it alone.`,
          );
        }
        await api.call(`/queue/${item.id}`, { method: "DELETE", query: { removeFromClient: true, blocklist: true, skipRedownload: false } });
        if (t.kind === "movie") await command(api, { name: "MoviesSearch", movieIds: [owner.id] });
        else {
          const episodeIds = [
            ...new Set(
              queue
                .filter((q) => q.downloadId && q.downloadId === item.downloadId)
                .map((q) => q.episodeId)
                .concat(item.episodeId)
                .filter(Boolean),
            ),
          ];
          if (episodeIds.length) await command(api, { name: "EpisodeSearch", episodeIds });
        }
        return `Removed the ${why ? "stuck " : ""}download "${item.title}" and blocked that release so it won't be picked again. Started a search for another copy; check title_status ${args({ ref: t.ref })} in a few minutes.`;
      },
    },
    {
      name: "list_releases",
      adminOnly: true,
      description:
        "Admins: every copy the indexers have for a movie, a season (packs) or one episode, best first, with quality, size, seeders and why Radarr/Sonarr would skip it. Each gets a short id (r1, r2…) for grab_release. Can take up to a minute.",
      inputSchema: {
        type: "object",
        properties: { ref, season: seasonProp, episode: { type: "integer", minimum: 1, description: "Shows: one episode (needs season)." } },
        required: ["ref"],
      },
      async run(a, ctx) {
        const t = await resolve(a.ref);
        let api: ArrApi | undefined;
        let query: Record<string, number>;
        if (t.kind === "movie") {
          api = radarr;
          if (!t.movie) throw new ToolError(`${t.label} isn't in Radarr.`);
          query = { movieId: t.movie.id };
        } else {
          api = sonarr;
          if (!t.series) throw new ToolError(`${t.label} isn't in Sonarr.`);
          if (a.season === undefined)
            throw new ToolError(`Give a season (and optionally an episode) for shows. title_status ${args({ ref: t.ref })} shows the seasons.`);
          if (a.episode !== undefined) {
            const e = (await sonarr!.call<Json[]>(`/episode`, { query: { seriesId: t.series.id, seasonNumber: Number(a.season) } })).find(
              (x) => x.episodeNumber === Number(a.episode),
            );
            if (!e) throw new ToolError(`No ${ep(Number(a.season), Number(a.episode))} in Sonarr.`);
            query = { episodeId: e.id };
          } else query = { seriesId: t.series.id, seasonNumber: Number(a.season) };
        }
        if (!api) throw new ToolError("That app isn't connected to the bot.");
        const found = await api.call<Json[]>(`/release`, { query, timeoutMs: 120_000 });
        if (!found.length) return `The indexers have nothing for ${t.label}${a.season !== undefined ? ` season ${String(a.season)}` : ""} right now.`;
        const rejected = (r: Json) => Boolean(r.rejected) || (Array.isArray(r.rejections) && r.rejections.length > 0);
        const sorted = [...found].sort(
          (x, y) =>
            Number(rejected(x)) - Number(rejected(y)) ||
            (y.qualityWeight ?? 0) - (x.qualityWeight ?? 0) ||
            (y.customFormatScore ?? 0) - (x.customFormatScore ?? 0) ||
            (y.seeders ?? 0) - (x.seeders ?? 0),
        );
        const mine = new Map<string, { app: "radarr" | "sonarr"; guid: string; indexerId: number; title: string }>();
        const rows = sorted.slice(0, 10).map((r, k) => {
          const id = `r${k + 1}`;
          mine.set(id, { app: t.kind === "movie" ? "radarr" : "sonarr", guid: r.guid, indexerId: r.indexerId, title: r.title });
          const reasons = (r.rejections ?? [])
            .map((x: Json | string) => (typeof x === "string" ? x : (x.reason ?? x.message)))
            .slice(0, 2)
            .join("; ");
          const age = r.ageHours !== undefined ? `${Math.round(r.ageHours / 24)}d old` : r.age !== undefined ? `${r.age}d old` : "";
          return `• ${id} · ${rejected(r) ? `⛔ skipped (${reasons || "rejected"})` : "✅ acceptable"} · "${r.title}" · ${quality(r.quality)} · ${gb(r.size)}${r.seeders !== undefined && r.seeders !== null ? ` · ${r.seeders} seeders` : ""}${age ? ` · ${age}` : ""}${r.indexer ? ` · ${r.indexer}` : ""}${r.fullSeason ? " · season pack" : ""}`;
        });
        releases.set(ctx.convId, mine);
        return `${found.length} release${found.length === 1 ? "" : "s"} for ${t.label}${a.season !== undefined ? ` season ${String(a.season)}${a.episode !== undefined ? ` episode ${String(a.episode)}` : ""}` : ""} (best first, top 10):\n${rows.join("\n")}\nNext: grab_release ${args({ release: "r1" })} to download one.`;
      },
    },
    {
      name: "grab_release",
      adminOnly: true,
      description: "Admins: sends one release from list_releases (r1, r2…) to the download client.",
      inputSchema: { type: "object", properties: { release: { type: "string", description: "The id from list_releases, e.g. r1." } }, required: ["release"] },
      async run(a, ctx) {
        const r = releases.get(ctx.convId)?.get(String(a.release ?? "").trim());
        if (!r) throw new ToolError("I don't have that release. Run list_releases first and use one of its ids (r1, r2…).");
        const api = r.app === "radarr" ? radarr : sonarr;
        if (!api) throw new ToolError("That app isn't connected to the bot.");
        await api.call(`/release`, { method: "POST", body: { guid: r.guid, indexerId: r.indexerId }, timeoutMs: 60_000 });
        return `Sent "${r.title}" to the download client. title_status shows its progress in a minute.`;
      },
    },
    {
      name: "remove_download",
      adminOnly: true,
      description:
        "Admins: removes a download from the queue and the download client (doesn't touch files already on Plex). Optionally blocks the release and searches again.",
      inputSchema: {
        type: "object",
        properties: {
          ref,
          queue_id: { type: "integer" },
          blocklist: { type: "boolean", description: "Block this release so it isn't picked again." },
          search: { type: "boolean", description: "Search for another copy afterwards." },
        },
        required: ["ref", "queue_id"],
      },
      async run(a) {
        const t = await resolve(a.ref);
        const api = t.kind === "movie" ? radarr : sonarr;
        const owner = t.kind === "movie" ? t.movie : t.series;
        if (!api || !owner) throw new ToolError(`${t.label} isn't in ${t.kind === "movie" ? "Radarr" : "Sonarr"}.`);
        const queue = await api.call<Json[]>(`/queue/details`, { query: t.kind === "movie" ? { movieId: owner.id } : { seriesId: owner.id } });
        const item = queue.find((q) => q.id === Number(a.queue_id));
        if (!item) throw new ToolError(`queue_id ${String(a.queue_id)} isn't in ${t.label}'s queue any more. Check title_status.`);
        await api.call(`/queue/${item.id}`, {
          method: "DELETE",
          query: { removeFromClient: true, blocklist: Boolean(a.blocklist), skipRedownload: !a.search },
        });
        if (a.search) {
          if (t.kind === "movie") await command(api, { name: "MoviesSearch", movieIds: [owner.id] });
          else if (item.episodeId) await command(api, { name: "EpisodeSearch", episodeIds: [item.episodeId] });
        }
        return `Removed "${item.title}"${a.blocklist ? " and blocked that release" : ""}${a.search ? ", and started a search for another copy" : ""}.`;
      },
    },
    {
      name: "set_monitored",
      adminOnly: true,
      description: "Admins: turns monitoring on or off for a movie, a whole show, or one season of a show (monitored means Radarr/Sonarr download it).",
      inputSchema: { type: "object", properties: { ref, monitored: { type: "boolean" }, season: seasonProp }, required: ["ref", "monitored"] },
      async run(a) {
        const t = await resolve(a.ref);
        const on = Boolean(a.monitored);
        if (t.kind === "movie") {
          if (!radarr || !t.movie) throw new ToolError(`${t.label} isn't in Radarr.`);
          await radarr.call(`/movie/editor`, { method: "PUT", body: { movieIds: [t.movie.id], monitored: on } });
          return `${t.label} is now ${on ? "monitored" : "not monitored"}.${on ? ` Next: search_again ${args({ ref: t.ref })}.` : ""}`;
        }
        if (!sonarr || !t.series) throw new ToolError(`${t.label} isn't in Sonarr.`);
        const s = await sonarr.call<Json>(`/series/${t.series.id}`);
        if (a.season !== undefined) {
          const n = Number(a.season);
          const seasons = (s.seasons ?? []) as Json[];
          if (!seasons.some((x) => x.seasonNumber === n)) throw new ToolError(`Sonarr has no season ${n} for ${t.label}.`);
          s.seasons = seasons.map((x) => (x.seasonNumber === n ? { ...x, monitored: on } : x));
          if (on) s.monitored = true;
        } else s.monitored = on;
        await sonarr.call(`/series/${s.id}`, { method: "PUT", body: s });
        return `${t.label}${a.season !== undefined ? ` season ${String(a.season)}` : ""} is now ${on ? "monitored" : "not monitored"}.${on ? ` Next: search_again ${args({ ref: t.ref, ...(a.season !== undefined ? { season: Number(a.season) } : {}) })}.` : ""}`;
      },
    },
  ];
  return tools.filter((x) => {
    // Only offer what the connected apps can do.
    if (
      [
        "downloads",
        "upcoming",
        "recent_activity",
        "search_again",
        "retry_download",
        "list_releases",
        "grab_release",
        "remove_download",
        "set_monitored",
      ].includes(x.name)
    )
      return Boolean(radarr || sonarr);
    if (x.name === "library_search" || x.name === "recently_added" || x.name === "what_to_watch") return Boolean(library);
    if (x.name === "find_title") return Boolean(seerr || radarr || sonarr || library);
    return Boolean(seerr || radarr || sonarr);
  });
}

/** Turns a tool failure into text the model can act on. */
