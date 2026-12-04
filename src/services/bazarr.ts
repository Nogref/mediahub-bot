/**
 * Bazarr (subtitles) API v1, as Bazarr's own routes define it: everything under
 * /api, the key in an X-API-KEY header, and Radarr/Sonarr IDs for titles.
 */
import { ApiError, request, type RequestOptions } from "../core/http.js";
import type { Config } from "../config.js";
import type { HealthCheckable } from "./simple.js";

/** A subtitle Bazarr knows about: a file next to the video (path), or a track inside it (embedded). */
export interface BazarrSub {
  name: string;
  code2: string;
  code3?: string;
  path?: string | null;
  forced?: boolean;
  hi?: boolean;
  embedded_track_id?: number | null;
}

export interface BazarrItem {
  title?: string;
  /** Movies. */
  radarrId?: number;
  /** Episodes. */
  sonarrSeriesId?: number;
  sonarrEpisodeId?: number;
  season?: number;
  episode?: number;
  subtitles: BazarrSub[];
  missing_subtitles: BazarrSub[];
}

export interface BazarrHistory {
  action?: number;
  timestamp?: string;
  provider?: string;
  subs_id?: string;
  subtitles_path?: string;
  language?: { name?: string; code2?: string; forced?: boolean; hi?: boolean };
}

const bool = (b: boolean | undefined) => (b ? "True" : "False");

export class BazarrClient implements HealthCheckable {
  readonly name = "Bazarr";
  constructor(private readonly cfg: NonNullable<Config["bazarr"]>) {}

  get language() {
    return this.cfg.language;
  }

  private call<T>(path: string, opts: RequestOptions = {}) {
    return request<T>(this.name, `${this.cfg.url}/api/${path}`, { ...opts, headers: { "X-API-KEY": this.cfg.apiKey, ...opts.headers } });
  }

  async health(): Promise<void> {
    await this.call(`system/status`, { timeoutMs: 5000 });
  }

  async movie(radarrId: number): Promise<BazarrItem | undefined> {
    const r = await this.call<{ data?: BazarrItem[] }>(`movies`, { query: { "radarrid[]": radarrId } });
    return r.data?.[0];
  }

  async episode(seriesId: number, episodeId: number): Promise<BazarrItem | undefined> {
    const r = await this.call<{ data?: BazarrItem[] }>(`episodes`, { query: { "seriesid[]": seriesId, "episodeid[]": episodeId } });
    return r.data?.find((e) => e.sonarrEpisodeId === episodeId) ?? r.data?.[0];
  }

  /** Searches the subtitle sites and downloads the best match (can take a minute). */
  async download(t: { movie?: number; series?: number; episode?: number }, language: string, opts: { forced?: boolean; hi?: boolean } = {}): Promise<void> {
    const q = { language, forced: bool(opts.forced), hi: bool(opts.hi) };
    if (t.movie) await this.call(`movies/subtitles`, { method: "PATCH", query: { radarrid: t.movie, ...q }, timeoutMs: 180_000, as: "text" });
    else await this.call(`episodes/subtitles`, { method: "PATCH", query: { seriesid: t.series, episodeid: t.episode, ...q }, timeoutMs: 180_000, as: "text" });
  }

  /** Re-times a subtitle file to the audio. */
  async sync(t: { movie?: number; episode?: number }, sub: BazarrSub): Promise<void> {
    await this.call(`subtitles`, {
      method: "PATCH",
      query: {
        action: "sync",
        language: sub.code2,
        path: sub.path ?? "",
        type: t.movie ? "movie" : "episode",
        id: t.movie ?? t.episode,
        forced: bool(sub.forced),
        hi: bool(sub.hi),
      },
      timeoutMs: 180_000,
      as: "text",
    });
  }

  async history(t: { movie?: number; episode?: number }): Promise<BazarrHistory[]> {
    const r = t.movie
      ? await this.call<{ data?: BazarrHistory[] }>(`movies/history`, { query: { radarrid: t.movie, length: 50 } })
      : await this.call<{ data?: BazarrHistory[] }>(`episodes/history`, { query: { episodeid: t.episode, length: 50 } });
    return r.data ?? [];
  }

  /** Throws a downloaded subtitle away, never uses it again, and looks for another. */
  async blacklist(
    t: { movie?: number; series?: number; episode?: number },
    h: { provider: string; subs_id: string; language: string; subtitles_path: string },
  ): Promise<void> {
    if (t.movie) await this.call(`movies/blacklist`, { method: "POST", query: { radarrid: t.movie, ...h }, timeoutMs: 180_000, as: "text" });
    else await this.call(`episodes/blacklist`, { method: "POST", query: { seriesid: t.series, episodeid: t.episode, ...h }, timeoutMs: 180_000, as: "text" });
  }

  /** Deletes a subtitle file (one that was added by hand, so it can't be blacklisted). */
  async remove(t: { movie?: number; series?: number; episode?: number }, sub: BazarrSub): Promise<void> {
    const q = { language: sub.code2, forced: bool(sub.forced), hi: bool(sub.hi), path: sub.path ?? "" };
    if (t.movie) await this.call(`movies/subtitles`, { method: "DELETE", query: { radarrid: t.movie, ...q }, as: "text" });
    else await this.call(`episodes/subtitles`, { method: "DELETE", query: { seriesid: t.series, episodeid: t.episode, ...q }, as: "text" });
  }

  async languages(): Promise<Array<{ name: string; code2: string; code3?: string; enabled?: boolean }>> {
    return this.call(`system/languages`);
  }
}

export { ApiError };
