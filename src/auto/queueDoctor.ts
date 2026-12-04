/**
 * The queue doctor: looks over everything in Radarr's and Sonarr's download
 * queues (not just members' requests) and fixes what's stuck:
 *
 *  - failed downloads, and ones that can't be used (a sample, no video, an
 *    .exe…): removed, that release blocklisted, and a new search started;
 *  - downloads that stalled (no seeds / no progress for AUTO_STALL_HOURS): the same;
 *  - downloads waiting for a manual import that's safe to do (matched by ID): imported;
 *  - downloads that aren't better than the copy already there: removed.
 *
 * It never touches files in the library. Anything it has no rule for goes to the
 * AI helper (AUTO_AI_FALLBACK) or to the admins. After AUTO_MAX_TRIES fixes of the
 * same title in a week it stops and asks an admin instead.
 */
import type { Store } from "../core/db.js";
import type { AiTask, FixOutcome } from "../core/module.js";
import { pickRelease } from "./aiJobs.js";
import { log } from "../core/logger.js";
import { claim, claimedBy, type Report } from "./runner.js";
import { labelFor, searchFor, video, type ArrApp, type Json } from "./arr.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const WEEK = 7 * 24 * HOUR;
const STATE_KEY = "auto.queue";

export interface QItem {
  app: ArrApp;
  key: string;
  ids: number[];
  downloadId?: string;
  release: string;
  label: string;
  state: string;
  status: string;
  tracked: string;
  messages: string[];
  added?: number;
  size: number;
  sizeLeft: number;
  eta?: string;
  movieId?: number;
  tmdbId?: number;
  seriesId?: number;
  tvdbId?: number;
  /** The show's TMDB ID (for the AI's ref). */
  showTmdbId?: number;
  episodeIds: number[];
}

export type Diagnosis =
  | { kind: "ok" }
  | { kind: "import"; reason: string; graceMs: number }
  | { kind: "drop"; reason: string; search: boolean; graceMs: number }
  | { kind: "unknown"; reason: string; graceMs: number };

const lower = (s: unknown) => String(s ?? "").toLowerCase();

/** One entry per download (Sonarr lists a season pack once per episode). */
export function groupQueue(app: ArrApp, records: Json[]): QItem[] {
  const groups = new Map<string, Json[]>();
  for (const r of records) {
    const k = r.downloadId ? `d:${r.downloadId}` : `q:${r.id}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  return [...groups.entries()].map(([k, rs]) => {
    const r = rs[0]!;
    const episodes = rs.map((x) => x.episode).filter(Boolean);
    const messages = [
      ...new Set(
        rs
          .flatMap((x) => (x.statusMessages ?? []).flatMap((m: Json) => m.messages ?? []))
          .filter(Boolean)
          .map(String),
      ),
    ];
    if (r.errorMessage) messages.push(String(r.errorMessage));
    return {
      app,
      key: `${app.key}:${k}`,
      ids: rs.map((x) => x.id),
      downloadId: r.downloadId ?? undefined,
      release: String(r.title ?? ""),
      label: labelFor(app, r, episodes),
      state: lower(r.trackedDownloadState),
      status: lower(r.status),
      tracked: lower(r.trackedDownloadStatus),
      messages,
      added: r.added ? Date.parse(r.added) : undefined,
      size: Number(r.size ?? 0),
      sizeLeft: Number(r.sizeleft ?? r.sizeLeft ?? 0),
      eta: r.estimatedCompletionTime ?? undefined,
      movieId: r.movieId ?? r.movie?.id ?? undefined,
      tmdbId: r.movie?.tmdbId ?? undefined,
      seriesId: r.seriesId ?? r.series?.id ?? undefined,
      tvdbId: r.series?.tvdbId ?? undefined,
      showTmdbId: r.series?.tmdbId ?? undefined,
      episodeIds: [...new Set(rs.map((x) => x.episodeId ?? x.episode?.id).filter((n): n is number => typeof n === "number"))],
    };
  });
}

/**
 * What's wrong with a download, and what to do about it (and how long to wait first). The AI's
 * title_status has a simpler "is it stuck?" for people (ai/arrTools.ts, stuckReason).
 */
export function diagnose(q: QItem, now: number, stallHours: number): Diagnosis {
  const text = q.messages.join(" | ");
  const why = (s: string) => (q.messages.length ? `${s}: ${q.messages.slice(0, 2).join("; ")}` : s);
  // Not ours to touch: waiting its turn, paused by someone, or already importing.
  if (["queued", "paused", "delay", "downloadclientunavailable"].includes(q.status)) return { kind: "ok" };
  if (["importing", "imported"].includes(q.state)) return { kind: "ok" };

  if (["failed", "failedpending"].includes(q.state) || q.status === "failed") {
    return { kind: "drop", reason: why("the download failed"), search: true, graceMs: 15 * MIN };
  }

  const blocked =
    q.state === "importblocked" || q.state === "importfailed" || (q.state === "importpending" && (q.tracked === "warning" || q.tracked === "error"));
  if (blocked) {
    if (/matched to (the )?(movie|series) by id|manual import required|via grab history/i.test(text)) {
      return { kind: "import", reason: why("it's waiting for a manual import"), graceMs: 10 * MIN };
    }
    if (/not an upgrade|not a custom format upgrade|existing file.*(better|same|equal)|already (been )?imported|not wanted in profile/i.test(text)) {
      return { kind: "drop", reason: why("it isn't better than the copy already in the library"), search: false, graceMs: 30 * MIN };
    }
    if (
      /sample|no (video )?files? (were )?found|no files found are eligible|invalid (video )?file|executable|\.exe\b|dangerous|unsupported extension|password|encrypted|no audio tracks/i.test(
        text,
      )
    ) {
      return { kind: "drop", reason: why("the download can't be used"), search: true, graceMs: 30 * MIN };
    }
    if (/archive|\.rar\b|unpack|extract/i.test(text)) {
      return { kind: "drop", reason: why("it was never unpacked"), search: true, graceMs: 2 * HOUR };
    }
    return { kind: "unknown", reason: why("it's downloaded but can't be imported"), graceMs: 30 * MIN };
  }

  const oldEnough = q.added === undefined || now - q.added >= stallHours * HOUR;
  const stalledMsg = /stalled|no connections|no seeds|no peers|not enough (seeds|peers)|metadata|timed out/i.test(text);
  const warn = q.tracked === "warning" || q.status === "warning" || q.status === "stalled";
  if ((stalledMsg || warn) && q.sizeLeft > 0) {
    return { kind: "drop", reason: why("the download stalled"), search: true, graceMs: oldEnough ? 20 * MIN : stallHours * HOUR };
  }
  if (q.added !== undefined && oldEnough && q.sizeLeft > 0 && !q.eta && q.status !== "completed") {
    return { kind: "drop", reason: `no progress for over ${stallHours} hours`, search: true, graceMs: 20 * MIN };
  }
  return { kind: "ok" };
}

interface Seen {
  since: number;
  kind: string;
  /** What we did, so the next run doesn't do it again. */
  did?: string;
  at?: number;
  aiAsked?: boolean;
  told?: boolean;
  importFailed?: boolean;
}
interface QueueState {
  seen: Record<string, Seen>;
  /** Fix times per title, for AUTO_MAX_TRIES. */
  tries: Record<string, number[]>;
  /** Titles we gave up on (so it's said once a week). */
  gaveUp: Record<string, number>;
  /** Releases that failed, per title (for the AI to steer clear of). */
  failed?: Record<string, string[]>;
  /** Titles the AI has picked a different copy for this week. */
  aiPicked?: Record<string, number>;
}

export interface QueueFix {
  app: "Radarr" | "Sonarr";
  label: string;
  reason: string;
  release: string;
  kind: "movie" | "tv";
  tmdbId?: number;
  tvdbId?: number;
}

export interface DoctorDeps {
  apps: ArrApp[];
  store: Pick<Store, "kvGet" | "kvSet">;
  stallHours: number;
  maxTries: number;
  /** The AI helper's go at something the doctor has no rule for (when AUTO_AI_FALLBACK). */
  aiFix?: () => ((q: QueueFix) => Promise<FixOutcome | undefined>) | undefined;
  /** The AI helper's go at choosing a different copy when a title keeps failing (AUTO_AI_FALLBACK). */
  aiTask?: () => ((job: AiTask) => Promise<FixOutcome | undefined>) | undefined;
  now?: () => number;
}

export class QueueDoctor {
  constructor(private readonly d: DoctorDeps) {}

  private now() {
    return this.d.now?.() ?? Date.now();
  }
  private load(): QueueState {
    const s = this.d.store.kvGet<QueueState>(STATE_KEY);
    return { seen: s?.seen ?? {}, tries: s?.tries ?? {}, gaveUp: s?.gaveUp ?? {}, failed: s?.failed ?? {}, aiPicked: s?.aiPicked ?? {} };
  }

  async items(): Promise<QItem[]> {
    const out: QItem[] = [];
    for (const app of video(this.d.apps)) {
      const query =
        app.key === "radarr" ? { page: 1, pageSize: 500, includeMovie: true } : { page: 1, pageSize: 500, includeSeries: true, includeEpisode: true };
      const res = await app.api.call<Json>(`/queue`, { query });
      out.push(...groupQueue(app, res.records ?? (Array.isArray(res) ? res : [])));
    }
    return out;
  }

  async run(manual = false): Promise<Report | undefined> {
    const now = this.now();
    const st = this.load();
    const items = await this.items();
    const fixed: string[] = [];
    const ask: string[] = [];
    const watching: string[] = [];
    const present = new Set(items.map((q) => q.key));
    for (const k of Object.keys(st.seen)) if (!present.has(k)) delete st.seen[k];
    for (const [k, ts] of Object.entries(st.tries)) {
      const recent = ts.filter((t) => now - t < WEEK);
      if (recent.length) st.tries[k] = recent;
      else {
        delete st.tries[k];
        delete st.failed![k];
      }
    }
    for (const [k, t] of Object.entries(st.gaveUp)) if (now - t > WEEK) delete st.gaveUp[k];
    for (const [k, t] of Object.entries(st.aiPicked!)) if (now - t > WEEK) delete st.aiPicked![k];

    for (const q of items) {
      const dx = diagnose(q, now, this.d.stallHours);
      if (dx.kind === "ok") {
        delete st.seen[q.key];
        continue;
      }
      const prev = st.seen[q.key];
      const seen = prev?.kind === dx.kind ? prev : (st.seen[q.key] = { since: now, kind: dx.kind });
      if (seen.did) {
        // Already acted on this one. Still here a while later after an import: that didn't take.
        if (now - (seen.at ?? now) < 45 * MIN || seen.did !== "import" || seen.importFailed) continue;
        seen.importFailed = true;
        seen.did = undefined;
      }
      if (seen.importFailed) {
        await this.unknown(q, `${dx.reason}, and importing it didn't work`, seen, fixed, ask);
        continue;
      }
      if (now - seen.since < dx.graceMs) {
        watching.push(
          `👀 **${q.label}** (${q.app.name}): ${dx.reason}. I'll step in ${soon(seen.since + dx.graceMs - now)} if it's still stuck${dx.kind === "drop" && dx.search ? ` (${q.app.name} often sorts these out itself first)` : ""}.`,
        );
        continue;
      }
      const title = titleKey(q);
      const who = claimedBy(claimKey(q));
      if (who && who !== "queue doctor") continue; // the AI fixer is on it

      const tries = st.tries[title] ?? [];
      if (dx.kind !== "unknown" && tries.length >= this.d.maxTries) {
        // Keeps failing: before giving up, the AI gets one go (a week) at choosing a clearly different copy.
        const ai = this.d.aiTask?.();
        if (ai && dx.kind === "drop" && dx.search && !st.aiPicked![title] && !st.gaveUp[title]) {
          st.aiPicked![title] = now;
          seen.did = "ai";
          seen.at = now;
          const failed = [...(st.failed![title] ?? []), q.release].slice(-8);
          try {
            await this.remove(q);
          } catch (err) {
            log.warn(`auto: queue doctor couldn't remove ${q.label} before asking the AI: ${(err as Error).message}`);
          }
          claim(claimKey(q), "queue doctor", 6 * HOUR);
          const ref = q.tmdbId ? `movie/${q.tmdbId}` : q.showTmdbId ? `show/${q.showTmdbId}` : undefined;
          const out = await ai({
            key: `auto:pick:${title}`,
            label: q.label,
            by: "the queue doctor",
            text: pickRelease({ label: q.label, ref, app: q.app.name, failed, tries: tries.length }),
          }).catch(() => undefined);
          if (out?.fixed) {
            st.tries[title] = [];
            fixed.push(
              `🤖 **${q.label}** (${q.app.name}): kept failing (${tries.length} fixes this week), so the AI helper picked a different copy: ${out.summary}`,
            );
          } else {
            st.gaveUp[title] = now;
            ask.push(
              `🛑 **${q.label}** (${q.app.name}): fixed ${tries.length} times this week and stuck again; the AI helper ${out ? `couldn't find a better copy: ${out.summary || "no luck"}` : "couldn't be reached"}. It needs a look.`,
            );
          }
          continue;
        }
        if (!st.gaveUp[title]) {
          st.gaveUp[title] = now;
          ask.push(
            `🛑 **${q.label}** (${q.app.name}): fixed ${tries.length} times this week and it's stuck again (${dx.reason}). I've stopped; it needs a look.`,
          );
        }
        continue;
      }

      try {
        if (dx.kind === "import") {
          const n = await this.manualImport(q);
          if (n) {
            seen.did = "import";
            seen.at = now;
            st.tries[title] = [...tries, now];
            fixed.push(`📥 **${q.label}** (${q.app.name}): ${dx.reason}. Imported ${n === 1 ? "it" : `${n} files`}.`);
            continue;
          }
          // Nothing safe to import: a problem without a rule.
          seen.importFailed = true;
          await this.unknown(q, `${dx.reason}, but nothing in it can be imported safely`, seen, fixed, ask);
          continue;
        }
        if (dx.kind === "drop") {
          await this.remove(q);
          let searched = false;
          if (dx.search) searched = await searchFor(q.app, { movieId: q.movieId, episodeIds: q.episodeIds }).catch(() => false);
          seen.did = "drop";
          seen.at = now;
          st.tries[title] = [...tries, now];
          st.failed![title] = [...(st.failed![title] ?? []), q.release].slice(-8);
          claim(claimKey(q), "queue doctor", 6 * HOUR);
          fixed.push(
            dx.search
              ? `🔧 **${q.label}** (${q.app.name}): ${dx.reason}. Removed it, blocklisted that release${searched ? " and searched for another copy" : ""}.`
              : `🧹 **${q.label}** (${q.app.name}): ${dx.reason}. Removed the download (the library copy stays).`,
          );
          log.info(`auto: queue doctor ${dx.search ? "replaced" : "removed"} ${q.release} (${q.label}): ${dx.reason}`);
          continue;
        }
        await this.unknown(q, dx.reason, seen, fixed, ask);
      } catch (err) {
        log.warn(`auto: queue doctor couldn't fix ${q.label}: ${(err as Error).message}`);
        if (!seen.told) {
          seen.told = true;
          ask.push(`⚠️ **${q.label}** (${q.app.name}): ${dx.reason}. I tried to fix it but ${q.app.name} said: ${(err as Error).message.slice(0, 160)}`);
        }
      }
    }
    this.d.store.kvSet(STATE_KEY, st);
    const lines = [...fixed, ...ask];
    if (!lines.length) {
      // Run by hand: say what it's keeping an eye on (just to them).
      if (manual && watching.length)
        return {
          level: "info",
          title: `Watching ${watching.length} download${watching.length === 1 ? "" : "s"}`,
          lines: watching,
          summary: `watching ${watching.length}`,
          quiet: true,
        };
      return undefined;
    }
    return {
      level: ask.length ? "warn" : "ok",
      title: ask.length && !fixed.length ? "Downloads that need a look" : `Fixed ${fixed.length} stuck download${fixed.length === 1 ? "" : "s"}`,
      lines,
      summary: `${fixed.length} fixed${ask.length ? `, ${ask.length} need a look` : ""}`,
    };
  }

  /** No rule for it: the AI helper gets one go (in the background), else the admins hear once. */
  private async unknown(q: QItem, reason: string, seen: Seen, fixed: string[], ask: string[]) {
    const ai = this.d.aiFix?.();
    if (ai && !seen.aiAsked && q.app.key !== "lidarr") {
      seen.aiAsked = true;
      claim(claimKey(q), "queue doctor", 2 * HOUR);
      const job: QueueFix = {
        app: q.app.name as "Radarr" | "Sonarr",
        label: q.label,
        reason,
        release: q.release,
        kind: q.app.key === "radarr" ? "movie" : "tv",
        tmdbId: q.tmdbId,
        tvdbId: q.tvdbId,
      };
      const out = await ai(job).catch((err) => (log.warn(`auto: the AI helper couldn't look at ${q.label}: ${(err as Error).message}`), undefined));
      if (out?.fixed) {
        seen.did = "ai";
        seen.at = this.now();
        fixed.push(`🤖 **${q.label}** (${q.app.name}): ${reason}. The AI helper took a look: ${out.summary}`);
        return;
      }
      if (out?.waiting) {
        seen.told = true;
        ask.push(`✋ **${q.label}** (${q.app.name}): ${reason}. The AI helper ${out.summary}.`);
        return;
      }
      if (out) {
        seen.told = true;
        ask.push(
          `🙋 **${q.label}** (${q.app.name}): ${reason}. The AI helper had a look but couldn't fix it: ${out.summary || "no luck"}. It needs a look in ${q.app.name} → Activity.`,
        );
        return;
      }
    }
    if (!seen.told) {
      seen.told = true;
      ask.push(`🙋 **${q.label}** (${q.app.name}): ${reason}. I don't have a safe fix for this one, so it needs a look in ${q.app.name} → Activity.`);
    }
  }

  private async remove(q: QItem) {
    const query = { removeFromClient: true, blocklist: true, skipRedownload: true };
    if (q.ids.length === 1) await q.app.api.call(`/queue/${q.ids[0]}`, { method: "DELETE", query });
    else await q.app.api.call(`/queue/bulk`, { method: "DELETE", query, body: { ids: q.ids } });
  }

  /** Imports the files that have nothing against them. Returns how many. */
  private async manualImport(q: QItem): Promise<number> {
    if (!q.downloadId) return 0;
    const preview = await q.app.api.call<Json[]>(`/manualimport`, { query: { downloadId: q.downloadId, filterExistingFiles: true } });
    const ok = (preview ?? []).filter(
      (f) => !(f.rejections ?? []).length && (q.app.key === "radarr" ? f.movie?.id : f.series?.id && (f.episodes ?? []).length),
    );
    if (!ok.length) return 0;
    await q.app.api.call(`/command`, {
      method: "POST",
      body: {
        name: "ManualImport",
        importMode: "auto",
        files: ok.map((f) => ({
          path: f.path,
          folderName: f.folderName,
          movieId: f.movie?.id,
          seriesId: f.series?.id,
          episodeIds: (f.episodes ?? []).map((e: Json) => e.id),
          quality: f.quality,
          languages: f.languages,
          releaseGroup: f.releaseGroup,
          downloadId: f.downloadId ?? q.downloadId,
          indexerFlags: f.indexerFlags,
          releaseType: f.releaseType,
        })),
      },
      timeoutMs: 30_000,
    });
    return ok.length;
  }
}

const soon = (ms: number) => (ms < 90 * MIN ? `in about ${Math.max(1, Math.round(ms / MIN))} min` : `in about ${Math.round(ms / HOUR)} h`);
const titleKey = (q: QItem) =>
  q.app.key === "radarr" ? `radarr:${q.movieId ?? q.release}` : `sonarr:${q.seriesId ?? q.release}:${[...q.episodeIds].sort().join(",")}`;
export const claimKey = (q: Pick<QItem, "tmdbId" | "tvdbId">) => (q.tmdbId ? `movie:${q.tmdbId}` : q.tvdbId ? `tv:${q.tvdbId}` : undefined);
