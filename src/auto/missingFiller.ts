/**
 * The missing-episode filler: every AUTO_MISSING_HOURS it asks Sonarr for
 * monitored episodes that aired over a day ago and still aren't downloaded,
 * and Radarr for monitored, released movies without a file, and searches for
 * them. Each title backs off (1, 2, 4, then 7 days between searches) so the
 * indexers aren't hammered, and a run searches at most AUTO_MISSING_PER_RUN.
 * The next run says which of them turned up.
 */
import type { Store } from "../core/db.js";
import { command, labelFor, type ArrApp, type Json } from "./arr.js";
import type { Report } from "./runner.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const STATE_KEY = "auto.missing";

interface Tried {
  n: number;
  at: number;
  label: string;
}
interface MissingState {
  tried: Record<string, Tried>;
}

export interface Wanted {
  key: string;
  app: ArrApp;
  label: string;
  /** Show name, for grouping in the report. */
  group: string;
  movieId?: number;
  episodeId?: number;
  seriesId?: number;
  season?: number;
}

/** 1, 2, 4, 7, 7, … days. */
export const backoff = (n: number) => Math.min(7, 2 ** Math.max(0, n - 1)) * DAY;

export interface MissingDeps {
  apps: ArrApp[];
  store: Pick<Store, "kvGet" | "kvSet">;
  perRun: number;
  now?: () => number;
}

export class MissingFiller {
  constructor(private readonly d: MissingDeps) {}

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  async wanted(): Promise<Wanted[]> {
    const now = this.now();
    const out: Wanted[] = [];
    for (const app of this.d.apps) {
      if (app.key === "sonarr") {
        const res = await app.api.call<Json>(`/wanted/missing`, {
          query: { page: 1, pageSize: 1000, includeSeries: true, monitored: true, sortKey: "airDateUtc", sortDirection: "descending" },
          timeoutMs: 30_000,
        });
        for (const e of res.records ?? []) {
          const aired = e.airDateUtc ? Date.parse(e.airDateUtc) : NaN;
          if (!Number.isFinite(aired) || now - aired < DAY || e.monitored === false) continue;
          out.push({
            key: `sonarr:${e.id}`,
            app,
            label: labelFor(app, { series: e.series, episode: e }),
            group: e.series?.title ?? "a show",
            episodeId: e.id,
            seriesId: e.seriesId,
            season: e.seasonNumber,
          });
        }
      } else if (app.key === "radarr") {
        const movies = await app.api.call<Json[]>(`/movie`, { timeoutMs: 60_000 });
        for (const m of movies ?? []) {
          if (!m.monitored || m.hasFile || !m.isAvailable) continue;
          if (m.added && now - Date.parse(m.added) < DAY) continue; // Radarr searched when it was added
          out.push({ key: `radarr:${m.id}`, app, label: labelFor(app, m), group: "movies", movieId: m.id });
        }
      }
    }
    return out;
  }

  async run(manual = false): Promise<Report | undefined> {
    const now = this.now();
    const st = this.d.store.kvGet<MissingState>(STATE_KEY) ?? { tried: {} };
    const wanted = await this.wanted();
    const stillMissing = new Set(wanted.map((w) => w.key));

    // What we searched for before and has turned up since.
    const found: string[] = [];
    for (const [k, t] of Object.entries(st.tried)) {
      if (stillMissing.has(k)) continue;
      // Only claim it if it's one of the apps we just looked at.
      if (this.d.apps.some((a) => k.startsWith(`${a.key}:`))) {
        found.push(t.label);
        delete st.tried[k];
      }
    }

    const due = wanted.filter((w) => {
      const t = st.tried[w.key];
      return !t || now - t.at >= backoff(t.n) || (manual && now - t.at >= HOUR);
    });
    // Oldest attempts first, never-tried before those.
    due.sort((a, b) => (st.tried[a.key]?.at ?? 0) - (st.tried[b.key]?.at ?? 0));
    const pick = due.slice(0, this.d.perRun);

    const byApp = new Map<ArrApp, Wanted[]>();
    for (const w of pick) byApp.set(w.app, [...(byApp.get(w.app) ?? []), w]);
    for (const [app, ws] of byApp) {
      if (app.key === "radarr") await command(app, { name: "MoviesSearch", movieIds: ws.map((w) => w.movieId!) });
      else await command(app, { name: "EpisodeSearch", episodeIds: ws.map((w) => w.episodeId!) });
    }
    for (const w of pick) st.tried[w.key] = { n: (st.tried[w.key]?.n ?? 0) + 1, at: now, label: w.label };
    this.d.store.kvSet(STATE_KEY, st);

    if (!pick.length && !found.length) {
      return manual
        ? { level: "info", title: "Missing check", lines: [], summary: wanted.length ? `${wanted.length} missing, all searched recently` : "nothing missing" }
        : undefined;
    }
    const shows = new Map<string, number>();
    let movies = 0;
    for (const w of pick) {
      if (w.app.key === "radarr") movies++;
      else shows.set(w.group, (shows.get(w.group) ?? 0) + 1);
    }
    const parts = [
      ...[...shows.entries()].slice(0, 8).map(([s, n]) => `${s} (${n} episode${n === 1 ? "" : "s"})`),
      ...(shows.size > 8 ? [`${shows.size - 8} more show${shows.size - 8 === 1 ? "" : "s"}`] : []),
      ...(movies ? [`${movies} movie${movies === 1 ? "" : "s"}`] : []),
    ];
    const lines: string[] = [];
    if (found.length) lines.push(`🎉 Turned up since the last search: ${list(found)}.`);
    if (pick.length)
      lines.push(
        `🔎 Searched for ${pick.length} missing: ${parts.join(", ")}.${due.length > pick.length ? ` ${due.length - pick.length} more next time.` : ""}`,
      );
    return {
      level: "info",
      title: found.length
        ? `${found.length} missing item${found.length === 1 ? "" : "s"} turned up`
        : `Searched for ${pick.length} missing item${pick.length === 1 ? "" : "s"}`,
      lines,
      summary: `searched ${pick.length}${found.length ? `, ${found.length} turned up` : ""} (${wanted.length} missing in all)`,
    };
  }
}

function list(xs: string[]): string {
  const shown = xs.slice(0, 10).map((x) => `**${x}**`);
  return xs.length > 10 ? `${shown.join(", ")} and ${xs.length - 10} more` : shown.join(", ");
}
