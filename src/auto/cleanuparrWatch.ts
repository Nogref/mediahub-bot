/**
 * Listens to Cleanuparr instead of fixing the queue itself. Cleanuparr (with the
 * download client's view: private torrents, strikes, malware) removes stuck and
 * bad downloads; this does the parts only the bot can:
 *
 *  - works out which movie or episodes a removed download was for (the arr's
 *    history, by the download's hash), so request trackers can say "that copy was
 *    a dud, finding another" instead of looking stuck;
 *  - counts removals per title, and when one keeps failing (AUTO_MAX_TRIES in a
 *    week) gives the AI helper one go at grabbing a clearly different copy, then
 *    asks the admins if that doesn't help;
 *  - claims the title for a while, so the request tracker's own stall fixer
 *    doesn't step in while Cleanuparr is on it.
 *
 * It never removes, blocklists or searches anything itself: Cleanuparr already did.
 */
import type { Store } from "../core/db.js";
import type { MatchKeys } from "../core/db.js";
import type { AiTask, FixOutcome } from "../core/module.js";
import { log } from "../core/logger.js";
import type { CleanuparrEvent } from "../notify/events.js";
import { reasonText } from "../webhooks/cleanuparr.js";
import { pickRelease } from "./aiJobs.js";
import { labelFor, video, type ArrApp, type Json } from "./arr.js";
import { claim } from "./runner.js";
import type { Report } from "./runner.js";

const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;
const STATE_KEY = "auto.cleanuparr";

/** What a download was for, from the arr's history. */
export interface Target {
  app: ArrApp;
  label: string;
  movieId?: number;
  seriesId?: number;
  episodeIds: number[];
  tmdbId?: number;
  tvdbId?: number;
  showTmdbId?: number;
}

interface WatchState {
  /** Removals per title this week (timestamps). */
  tries: Record<string, number[]>;
  /** Release names that were removed, per title (last 8). */
  failed: Record<string, string[]>;
  aiPicked: Record<string, number>;
  gaveUp: Record<string, number>;
  /** When the last event arrived (shown in /admin auto status). */
  lastEventAt?: number;
}

export interface WatchDeps {
  apps: ArrApp[];
  store: Pick<Store, "kvGet" | "kvSet">;
  maxTries: number;
  /** The AI helper (AUTO_AI_FALLBACK). */
  aiTask?: () => ((job: AiTask) => Promise<FixOutcome | undefined>) | undefined;
  /** A download for this title was thrown out and another is being looked for (request trackers). */
  onReplacing?: (match: MatchKeys, label: string) => void;
  now?: () => number;
}

export class CleanuparrWatch {
  constructor(private readonly d: WatchDeps) {}

  private now() {
    return this.d.now?.() ?? Date.now();
  }
  private load(): WatchState {
    const s = this.d.store.kvGet<WatchState>(STATE_KEY);
    return { tries: s?.tries ?? {}, failed: s?.failed ?? {}, aiPicked: s?.aiPicked ?? {}, gaveUp: s?.gaveUp ?? {}, lastEventAt: s?.lastEventAt };
  }

  /** When Cleanuparr last sent anything (undefined: never). */
  lastEventAt(): number | undefined {
    return this.d.store.kvGet<WatchState>(STATE_KEY)?.lastEventAt;
  }

  /** Finds the movie or episodes a download was for, by its hash, in the arr's history. */
  async target(ev: Pick<CleanuparrEvent, "hash" | "app">): Promise<Target | undefined> {
    if (!ev.hash) return undefined;
    const apps = video(this.d.apps).filter((a) => !ev.app || a.key === ev.app);
    for (const app of apps) {
      const include = app.key === "radarr" ? { includeMovie: true } : { includeSeries: true, includeEpisode: true };
      // The arrs keep torrent hashes in upper case; Cleanuparr sends them in lower case.
      for (const id of [...new Set([ev.hash.toUpperCase(), ev.hash])]) {
        const res = await app.api.call<Json>(`/history`, { query: { page: 1, pageSize: 50, downloadId: id, ...include } }).catch((err) => {
          log.debug(`auto: cleanuparr: ${app.name} history for ${id} failed: ${(err as Error).message}`);
          return undefined;
        });
        const recs: Json[] = (res?.records ?? (Array.isArray(res) ? res : [])).filter((r: Json) => !r.downloadId || lower(r.downloadId) === lower(id));
        if (!recs.length) continue;
        const first = recs[0];
        if (app.key === "radarr") {
          const movie = first.movie ?? {};
          return {
            app,
            label: labelFor(app, first.movie ? first : { title: first.sourceTitle }),
            movieId: first.movieId,
            episodeIds: [],
            tmdbId: movie.tmdbId,
          };
        }
        const episodes = new Map<number, Json>();
        for (const r of recs) if (r.episodeId) episodes.set(r.episodeId, r.episode ?? { id: r.episodeId });
        const series = first.series ?? {};
        return {
          app,
          label: labelFor(
            app,
            { series: first.series ?? { title: first.sourceTitle } },
            [...episodes.values()].filter((e) => e.seasonNumber !== undefined),
          ),
          seriesId: first.seriesId,
          episodeIds: [...episodes.keys()],
          tvdbId: series.tvdbId,
          showTmdbId: series.tmdbId,
        };
      }
    }
    return undefined;
  }

  /** Acts on one event. Returns a report when the admins should hear something. */
  async handle(ev: CleanuparrEvent): Promise<Report | undefined> {
    const now = this.now();
    const st = this.load();
    st.lastEventAt = now;
    this.d.store.kvSet(STATE_KEY, st);
    if (ev.kind !== "removed" && ev.kind !== "strike") return undefined;

    const t = await this.target(ev);
    if (!t) {
      log.info(`auto: cleanuparr ${ev.kind} for "${ev.item}" (${ev.reason ?? "?"}): couldn't tell which title it was for`);
      return undefined;
    }
    const key = claimKey(t);
    if (ev.kind === "strike") {
      // Cleanuparr is watching it: the request tracker's stall fixer can wait.
      claim(key, "cleanuparr", 2 * HOUR);
      return undefined;
    }

    claim(key, "cleanuparr", 6 * HOUR);
    const match = matchFor(t);
    if (match) this.d.onReplacing?.(match, t.label);

    // Count it, and step in if this title keeps getting bad copies.
    for (const [k, ts] of Object.entries(st.tries)) {
      const recent = ts.filter((x) => now - x < WEEK);
      if (recent.length) st.tries[k] = recent;
      else {
        delete st.tries[k];
        delete st.failed[k];
      }
    }
    for (const m of [st.aiPicked, st.gaveUp]) for (const [k, x] of Object.entries(m)) if (now - x > WEEK) delete m[k];
    const title = titleKey(t);
    const tries = [...(st.tries[title] ?? []), now];
    st.tries[title] = tries;
    st.failed[title] = [...(st.failed[title] ?? []), ev.item].filter(Boolean).slice(-8);
    this.d.store.kvSet(STATE_KEY, st);
    log.info(`auto: cleanuparr removed ${ev.item} (${t.label}): ${reasonText(ev.reason)} (${tries.length} this week)`);
    if (tries.length < this.d.maxTries || st.gaveUp[title]) return undefined;

    const ai = this.d.aiTask?.();
    if (ai && !st.aiPicked[title]) {
      st.aiPicked[title] = now;
      this.d.store.kvSet(STATE_KEY, st);
      const ref = t.tmdbId ? `movie/${t.tmdbId}` : t.showTmdbId ? `show/${t.showTmdbId}` : undefined;
      const out = await ai({
        key: `auto:pick:${title}`,
        label: t.label,
        by: "Cleanuparr",
        text: pickRelease({ label: t.label, ref, app: t.app.name, failed: st.failed[title] ?? [], tries: tries.length, by: "Cleanuparr" }),
      }).catch(() => undefined);
      const after = this.load();
      if (out?.fixed) {
        after.tries[title] = [];
        this.d.store.kvSet(STATE_KEY, after);
        return {
          level: "ok",
          title: `Picked a different copy of ${t.label}`,
          lines: [
            `🤖 **${t.label}** (${t.app.name}): Cleanuparr removed ${tries.length} bad copies this week, so the AI helper picked a different one: ${out.summary}`,
          ],
          summary: `AI picked another copy of ${t.label}`,
        };
      }
      after.gaveUp[title] = now;
      this.d.store.kvSet(STATE_KEY, after);
      return {
        level: "warn",
        title: `${t.label} keeps failing`,
        lines: [
          `🛑 **${t.label}** (${t.app.name}): Cleanuparr removed ${tries.length} bad copies this week; the AI helper ${out ? `couldn't find a better one: ${out.summary || "no luck"}` : "couldn't be reached"}. It needs a look.`,
        ],
        summary: `${t.label} keeps failing`,
      };
    }
    st.gaveUp[title] = now;
    this.d.store.kvSet(STATE_KEY, st);
    return {
      level: "warn",
      title: `${t.label} keeps failing`,
      lines: [
        `🛑 **${t.label}** (${t.app.name}): Cleanuparr removed ${tries.length} bad copies this week (latest: ${reasonText(ev.reason)}). It needs a look in ${t.app.name} → Activity.`,
      ],
      summary: `${t.label} keeps failing`,
    };
  }
}

const lower = (s: unknown) => String(s ?? "").toLowerCase();
const titleKey = (t: Target) => (t.app.key === "radarr" ? `radarr:${t.movieId}` : `sonarr:${t.seriesId}:${[...t.episodeIds].sort().join(",")}`);
/** Same keys as the queue doctor and the request trackers (auto/runner.ts claims). */
const claimKey = (t: Target) => (t.tmdbId ? `movie:${t.tmdbId}` : t.tvdbId ? `tv:${t.tvdbId}` : undefined);
function matchFor(t: Target): MatchKeys | undefined {
  if (t.app.key === "radarr" && t.tmdbId) return { kind: "movie", tmdbId: t.tmdbId };
  if (t.app.key === "sonarr" && (t.tvdbId || t.showTmdbId)) return { kind: "tv", tvdbId: t.tvdbId, tmdbId: t.showTmdbId };
  return undefined;
}
