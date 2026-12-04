/**
 * The *arr apps the automations work with, and the few calls they share.
 * Radarr and Sonarr need an API key; Lidarr is only watched for health.
 */
import type { Config } from "../config.js";
import { ArrApi } from "../redownload/arr.js";

export type Json = Record<string, any>;

export interface ArrApp {
  key: "radarr" | "sonarr" | "lidarr";
  name: "Radarr" | "Sonarr" | "Lidarr";
  api: ArrApi;
}

export function arrApps(cfg: Pick<Config, "radarr" | "sonarr" | "lidarr">): ArrApp[] {
  const out: ArrApp[] = [];
  if (cfg.radarr?.apiKey) out.push({ key: "radarr", name: "Radarr", api: new ArrApi("Radarr", `${cfg.radarr.url}/api/v3`, cfg.radarr.apiKey) });
  if (cfg.sonarr?.apiKey) out.push({ key: "sonarr", name: "Sonarr", api: new ArrApi("Sonarr", `${cfg.sonarr.url}/api/v3`, cfg.sonarr.apiKey) });
  if (cfg.lidarr) out.push({ key: "lidarr", name: "Lidarr", api: new ArrApi("Lidarr", `${cfg.lidarr.url}/api/v1`, cfg.lidarr.apiKey) });
  return out;
}

export const video = (apps: ArrApp[]) => apps.filter((a) => a.key !== "lidarr");

export async function command(app: ArrApp, body: Json): Promise<void> {
  await app.api.call(`/command`, { method: "POST", body, timeoutMs: 30_000 });
}

/** Searches again for what a download was for. */
export async function searchFor(app: ArrApp, t: { movieId?: number; episodeIds?: number[]; seriesId?: number; seasonNumber?: number }): Promise<boolean> {
  if (app.key === "radarr" && t.movieId) return command(app, { name: "MoviesSearch", movieIds: [t.movieId] }).then(() => true);
  if (app.key === "sonarr" && t.episodeIds?.length) return command(app, { name: "EpisodeSearch", episodeIds: t.episodeIds }).then(() => true);
  if (app.key === "sonarr" && t.seriesId && t.seasonNumber !== undefined) return command(app, { name: "SeasonSearch", seriesId: t.seriesId, seasonNumber: t.seasonNumber }).then(() => true);
  return false;
}

/** "Dune: Part Two (2024)", "Severance · S02E03", "Severance · Season 2". */
export function labelFor(app: ArrApp, r: Json, episodes: Json[] = []): string {
  if (app.key === "radarr") {
    const m = r.movie ?? r;
    return m?.title ? `${m.title}${m.year ? ` (${m.year})` : ""}` : (r.title ?? r.sourceTitle ?? "Unknown movie");
  }
  const show = r.series?.title ?? r.title ?? "Unknown show";
  const eps = episodes.length ? episodes : r.episode ? [r.episode] : [];
  if (!eps.length) return show;
  if (eps.length === 1) return `${show} · S${pad(eps[0].seasonNumber)}E${pad(eps[0].episodeNumber)}`;
  const seasons = [...new Set(eps.map((e) => e.seasonNumber))];
  return seasons.length === 1 ? `${show} · Season ${seasons[0]} (${eps.length} episodes)` : `${show} · ${eps.length} episodes`;
}

const pad = (n: unknown) => String(n ?? "?").padStart(2, "0");

/** "2 h 10 min", "45 min". */
export function duration(minutes: number): string {
  const m = Math.round(minutes);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
}

export function gb(bytes: number): string {
  const g = bytes / 1024 ** 3;
  return g >= 100 ? `${Math.round(g)} GB` : g >= 1 ? `${g.toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
}
