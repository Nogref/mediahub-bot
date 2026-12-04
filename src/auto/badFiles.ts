/**
 * The bad-file check: looks at every movie and episode Radarr/Sonarr import
 * and flags copies that are clearly wrong:
 *
 *  - a camera copy (CAM / telesync / telecine) recorded in a cinema;
 *  - much shorter than the movie or episode runs (cut off, or a sample);
 *  - no audio in the title's original language or one of AUTO_GOOD_LANGUAGES;
 *  - empty or unreadable (tiny, or no video track).
 *
 * Replacing a file deletes it, so it always waits for an admin's OK (Discord
 * button, the website, or a link in the email / push). On OK: that release is
 * blocklisted, the file deleted, and a new search started.
 */
import type { Store } from "../core/db.js";
import { log } from "../core/logger.js";
import { durationLabel as duration, sizeLabel as gb } from "../core/util.js";
import { labelFor, searchFor, video, type ArrApp, type Json } from "./arr.js";
import type { Report } from "./runner.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const STATE_KEY = "auto.badfiles";

export interface FileFacts {
  kind: "movie" | "episode";
  size: number;
  /** Seconds, from the file's media info. */
  runtimeSec?: number;
  /** Minutes, from Radarr/Sonarr's metadata. */
  expectedMin?: number;
  /** Audio languages (names). Empty when unknown. */
  audio: string[];
  original?: string;
  quality?: string;
  release?: string;
  mediaInfo: boolean;
  hasVideo: boolean;
}

const CODES: Record<string, string> = {
  eng: "English",
  en: "English",
  fre: "French",
  fra: "French",
  fr: "French",
  ger: "German",
  deu: "German",
  de: "German",
  spa: "Spanish",
  es: "Spanish",
  ita: "Italian",
  it: "Italian",
  jpn: "Japanese",
  ja: "Japanese",
  kor: "Korean",
  ko: "Korean",
  chi: "Chinese",
  zho: "Chinese",
  zh: "Chinese",
  cmn: "Chinese",
  yue: "Cantonese",
  rus: "Russian",
  ru: "Russian",
  por: "Portuguese",
  pt: "Portuguese",
  hin: "Hindi",
  hi: "Hindi",
  dut: "Dutch",
  nld: "Dutch",
  nl: "Dutch",
  swe: "Swedish",
  sv: "Swedish",
  nor: "Norwegian",
  nob: "Norwegian",
  no: "Norwegian",
  dan: "Danish",
  da: "Danish",
  fin: "Finnish",
  fi: "Finnish",
  pol: "Polish",
  pl: "Polish",
  tur: "Turkish",
  tr: "Turkish",
  ara: "Arabic",
  ar: "Arabic",
  heb: "Hebrew",
  he: "Hebrew",
  tha: "Thai",
  th: "Thai",
  cze: "Czech",
  ces: "Czech",
  cs: "Czech",
  hun: "Hungarian",
  hu: "Hungarian",
  gre: "Greek",
  ell: "Greek",
  el: "Greek",
  ukr: "Ukrainian",
  uk: "Ukrainian",
  vie: "Vietnamese",
  vi: "Vietnamese",
  ind: "Indonesian",
  id: "Indonesian",
  may: "Malay",
  msa: "Malay",
  tam: "Tamil",
  tel: "Telugu",
  ben: "Bengali",
  per: "Persian",
  fas: "Persian",
  rum: "Romanian",
  ron: "Romanian",
  bul: "Bulgarian",
  hrv: "Croatian",
  srp: "Serbian",
  slv: "Slovenian",
  slo: "Slovak",
  slk: "Slovak",
  ice: "Icelandic",
  isl: "Icelandic",
  tgl: "Tagalog",
  fil: "Filipino",
  cat: "Catalan",
  baq: "Basque",
  eus: "Basque",
  glg: "Galician",
  lit: "Lithuanian",
  lav: "Latvian",
  est: "Estonian",
  mal: "Malayalam",
  kan: "Kannada",
  mar: "Marathi",
  pan: "Punjabi",
  urd: "Urdu",
};
const UNKNOWN = /^(und|unknown|mis|mul|zxx|qaa|)$/i;

/** "eng/fre", "English / French" or ["English"] → ["English", "French"]; [] when any track is unknown. */
export function audioLanguages(raw: unknown): string[] {
  const parts = (Array.isArray(raw) ? raw.map((x) => (typeof x === "string" ? x : (x?.name ?? ""))) : String(raw ?? "").split(/[/,|]/)).map((s) => s.trim());
  if (!parts.length || parts.some((p) => UNKNOWN.test(p))) return [];
  return [...new Set(parts.map((p) => CODES[p.toLowerCase()] ?? p.replace(/\b\w/g, (c: string) => c.toUpperCase())))];
}

/** "1:45:12", "01:45:12.123", "45:12" → seconds. */
export function runtimeSeconds(raw: unknown): number | undefined {
  if (typeof raw === "number") return raw;
  const m = /^(?:(\d+):)?(\d+):(\d+)(?:\.\d+)?$/.exec(String(raw ?? "").trim());
  if (!m) return undefined;
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

const CAM_QUALITY = /^(cam|telesync|telecine|workprint|dvdscr|regional)$/i;
const CAM_RELEASE = /(?:^|[.\s_[(-])(hd-?cam|cam-?rip|cam|hd-?ts|telesync|tsrip|hd-?tc|telecine|pdvd|pre-?dvd)(?=$|[.\s_\])-])/i;

/** What's wrong with a file, in words (empty: looks fine). */
export function inspect(f: FileFacts, goodLanguages: string[]): string[] {
  const problems: string[] = [];
  const what = f.kind === "movie" ? "movie" : "episode";
  const tooSmall = f.size > 0 && f.size < (f.kind === "movie" ? 50 : 10) * 1024 ** 2;
  if (tooSmall || (f.mediaInfo && !f.hasVideo && (f.runtimeSec ?? 0) === 0)) {
    problems.push(`the file looks empty or broken (${gb(f.size)}${f.mediaInfo && !f.hasVideo ? ", no video track" : ""})`);
    return problems;
  }
  const release = (f.release ?? "").replace(/\.(mkv|mp4|avi|m4v|ts|wmv)$/i, "");
  if ((f.quality && CAM_QUALITY.test(f.quality)) || CAM_RELEASE.test(release)) {
    problems.push("it's a camera copy (CAM / telesync) recorded in a cinema");
  }
  if (f.runtimeSec && f.expectedMin) {
    const actual = f.runtimeSec / 60;
    const short = f.kind === "movie" ? f.expectedMin >= 40 && actual < f.expectedMin * 0.75 : f.expectedMin >= 10 && actual < f.expectedMin * 0.5;
    if (short) problems.push(`it's only ${duration(actual)} long, but the ${what} runs ${duration(f.expectedMin)} (cut off, or a sample?)`);
  }
  if (f.audio.length && f.original && !UNKNOWN.test(f.original)) {
    const ok = new Set([f.original, ...goodLanguages].map((l) => l.toLowerCase()));
    if (!f.audio.some((a) => ok.has(a.toLowerCase()))) {
      problems.push(
        `it only has ${f.audio.join(" / ")} audio (the ${what} is in ${f.original}${goodLanguages.filter((l) => l.toLowerCase() !== f.original!.toLowerCase()).length ? `; ${goodLanguages.join(" or ")} would also do` : ""})`,
      );
    }
  }
  return problems;
}

/** One flagged file, waiting for an admin's OK to replace it. */
export interface BadFile {
  app: "radarr" | "sonarr";
  label: string;
  problems: string[];
  fileId: number;
  movieId?: number;
  seriesId?: number;
  episodeIds?: number[];
  /** The grab behind it, to blocklist on replace. */
  downloadId?: string;
  release?: string;
  size: number;
  /** The AI's ref for it (movie/438631, show/1399), when known. */
  ref?: string;
}

interface BadState {
  lastAt?: number;
  /** File keys already looked at (radarr:file:12). */
  checked: Record<string, number>;
}

export interface BadFileDeps {
  apps: ArrApp[];
  store: Pick<Store, "kvGet" | "kvSet">;
  languages: string[];
  /** A file needs an admin's OK (the module posts it and keeps it). */
  flag: (f: BadFile) => Promise<"new" | "known" | "cleared">;
  now?: () => number;
}

export class BadFileCheck {
  constructor(private readonly d: BadFileDeps) {}

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  async run(): Promise<Report | undefined> {
    const now = this.now();
    const st = this.d.store.kvGet<BadState>(STATE_KEY) ?? { checked: {} };
    const since = Math.max(st.lastAt ? st.lastAt - 10 * 60_000 : now - DAY, now - 7 * DAY);
    const flagged: string[] = [];
    let looked = 0;
    for (const app of video(this.d.apps)) {
      const files = await this.imported(app, since);
      for (const f of files) {
        const key = `${app.key}:file:${f.fileId}`;
        if (st.checked[key]) continue;
        st.checked[key] = now;
        looked++;
        const facts = await this.facts(app, f).catch((err) => (log.warn(`auto: couldn't read ${f.label}'s file: ${(err as Error).message}`), undefined));
        if (!facts) continue;
        const problems = inspect(facts, this.d.languages);
        if (!problems.length) continue;
        const bad: BadFile = { ...f, problems, release: facts.release ?? f.release, size: facts.size };
        if ((await this.d.flag(bad)) === "new") flagged.push(f.label);
        log.info(`auto: bad-file check flagged ${f.label}: ${problems.join("; ")}`);
      }
    }
    for (const [k, t] of Object.entries(st.checked)) if (now - t > 30 * DAY) delete st.checked[k];
    st.lastAt = now;
    this.d.store.kvSet(STATE_KEY, st);
    if (!looked) return undefined;
    // Each flagged file was already posted with its own Replace / Keep buttons and links.
    return {
      level: flagged.length ? "action" : "info",
      title: "Bad-file check",
      lines: [],
      summary: flagged.length
        ? `flagged ${flagged.length} of ${looked} new file${looked === 1 ? "" : "s"}`
        : `checked ${looked} new file${looked === 1 ? "" : "s"}, all fine`,
    };
  }

  /** Files imported since `since` that are still in the library. */
  private async imported(app: ArrApp, since: number): Promise<Array<Omit<BadFile, "problems" | "size">>> {
    const query =
      app.key === "radarr"
        ? { date: new Date(since).toISOString(), includeMovie: true }
        : { date: new Date(since).toISOString(), includeSeries: true, includeEpisode: true };
    const hist = (await app.api.call<Json[]>(`/history/since`, { query })) ?? [];
    const imports = hist.filter((h) => h.eventType === "downloadFolderImported");
    const out = new Map<string, Omit<BadFile, "problems" | "size">>();
    for (const h of imports) {
      if (app.key === "radarr") {
        const movie = h.movie ?? (await app.api.call<Json>(`/movie/${h.movieId}`).catch(() => undefined));
        const fileId = movie?.movieFile?.id ?? movie?.movieFileId;
        if (!fileId || out.has(`f${fileId}`)) continue;
        out.set(`f${fileId}`, {
          app: "radarr",
          label: labelFor(app, { movie }),
          fileId,
          movieId: h.movieId,
          downloadId: h.downloadId ?? undefined,
          release: h.sourceTitle,
        });
      } else {
        const ep = h.episode ?? (await app.api.call<Json>(`/episode/${h.episodeId}`).catch(() => undefined));
        const fileId = ep?.episodeFileId;
        if (!fileId) continue;
        const prev = out.get(`f${fileId}`);
        if (prev) {
          prev.episodeIds = [...new Set([...(prev.episodeIds ?? []), h.episodeId])];
          continue;
        }
        out.set(`f${fileId}`, {
          app: "sonarr",
          label: labelFor(app, { series: h.series, episode: ep }),
          fileId,
          seriesId: h.seriesId,
          episodeIds: [h.episodeId],
          downloadId: h.downloadId ?? undefined,
          release: h.sourceTitle,
          ref: h.series?.tmdbId ? `show/${h.series.tmdbId}` : undefined,
        });
      }
    }
    return [...out.values()];
  }

  private async facts(app: ArrApp, f: Omit<BadFile, "problems" | "size">): Promise<FileFacts | undefined> {
    if (app.key === "radarr") {
      const movie = await app.api.call<Json>(`/movie/${f.movieId}`);
      const file = movie.movieFile;
      if (!file || file.id !== f.fileId) return undefined; // already replaced
      return factsOf("movie", file, movie.runtime, movie.originalLanguage?.name);
    }
    const file = await app.api.call<Json>(`/episodefile/${f.fileId}`).catch(() => undefined);
    if (!file) return undefined;
    const series = await app.api.call<Json>(`/series/${f.seriesId}`).catch(() => undefined);
    return factsOf("episode", file, series?.runtime, series?.originalLanguage?.name);
  }
}

function factsOf(kind: "movie" | "episode", file: Json, expected: unknown, original: unknown): FileFacts {
  const mi = file.mediaInfo;
  return {
    kind,
    size: Number(file.size ?? 0),
    runtimeSec: runtimeSeconds(mi?.runTime),
    expectedMin: Number(expected) > 0 ? Number(expected) : undefined,
    audio: audioLanguages(mi?.audioLanguages),
    original: typeof original === "string" ? original : undefined,
    quality: file.quality?.quality?.name,
    release: file.sceneName || file.relativePath || undefined,
    mediaInfo: Boolean(mi),
    hasVideo: Boolean(mi?.videoCodec || mi?.videoFormat),
  };
}

/**
 * Replaces a flagged file: blocklists the release behind it, deletes the file
 * and searches again. Returns what happened, in words.
 */
export async function replaceFile(app: ArrApp, b: BadFile): Promise<string> {
  // Still the same file? (Someone may have replaced it already.)
  if (app.key === "radarr") {
    const movie = await app.api.call<Json>(`/movie/${b.movieId}`);
    if (movie.movieFile?.id !== b.fileId) return "It's already been replaced, so I left it alone.";
  } else {
    const file = await app.api.call<Json>(`/episodefile/${b.fileId}`).catch(() => undefined);
    if (!file) return "It's already been replaced, so I left it alone.";
  }
  let blocked = false;
  if (b.downloadId) {
    const hist =
      app.key === "radarr"
        ? await app.api.call<Json[]>(`/history/movie`, { query: { movieId: b.movieId! } }).catch(() => [] as Json[])
        : await app.api.call<Json[]>(`/history/series`, { query: { seriesId: b.seriesId! } }).catch(() => [] as Json[]);
    const grab = (Array.isArray(hist) ? hist : ((hist as Json).records ?? []))
      .filter((h: Json) => h.eventType === "grabbed" && h.downloadId === b.downloadId)
      .sort((x: Json, y: Json) => Date.parse(y.date) - Date.parse(x.date))[0];
    if (grab) {
      await app.api.call(`/history/failed/${grab.id}`, { method: "POST" });
      blocked = true;
    }
  }
  await app.api.call(app.key === "radarr" ? `/moviefile/${b.fileId}` : `/episodefile/${b.fileId}`, { method: "DELETE" });
  const searched = await searchFor(app, { movieId: b.movieId, episodeIds: b.episodeIds }).catch(() => false);
  return `Deleted the bad copy${blocked ? ", blocklisted that release" : ""}${searched ? " and searched for a better one" : ""}.${blocked ? "" : " (I couldn't find the grab behind it, so the same release could come back; I'll flag it again if it does.)"}`;
}

/**
 * The file behind a title (a movie, or one episode), as a BadFile to ask about
 * replacing: for the AI's flag_bad_file tool.
 */
export async function badFileFor(apps: ArrApp[], ref: string, season: number | undefined, episode: number | undefined, reason: string): Promise<BadFile> {
  const m = /^(movie|show|tv|series)[/:](?:tmdb[/:])?(\d+)$/i.exec(ref.trim());
  if (!m) throw new Error(`"${ref}" isn't a ref like movie/438631 or show/1399.`);
  const tmdbId = Number(m[2]);
  const movieRef = m[1]!.toLowerCase() === "movie";
  const app = apps.find((a) => a.key === (movieRef ? "radarr" : "sonarr"));
  if (!app) throw new Error(`${movieRef ? "Radarr" : "Sonarr"} isn't set up with an API key.`);
  const lastImport = (hist: Json[], match: (h: Json) => boolean) =>
    (Array.isArray(hist) ? hist : ((hist as Json).records ?? []))
      .filter((h: Json) => h.eventType === "downloadFolderImported" && match(h))
      .sort((x: Json, y: Json) => Date.parse(y.date) - Date.parse(x.date))[0];
  if (movieRef) {
    const movie = (await app.api.call<Json[]>(`/movie`, { query: { tmdbId } }))[0];
    const file = movie?.movieFile;
    if (!file) throw new Error("That movie has no file on the server.");
    const h = lastImport(await app.api.call<Json[]>(`/history/movie`, { query: { movieId: movie.id } }).catch(() => []), () => true);
    return {
      app: "radarr",
      label: labelFor(app, movie),
      problems: [reason],
      fileId: file.id,
      movieId: movie.id,
      downloadId: h?.downloadId ?? undefined,
      release: file.sceneName || file.relativePath,
      size: Number(file.size ?? 0),
      ref: `movie/${tmdbId}`,
    };
  }
  if (season === undefined || episode === undefined) throw new Error("For a show, give the season and episode.");
  const show = (await app.api.call<Json[]>(`/series`)).find((x) => x.tmdbId === tmdbId);
  if (!show) throw new Error("That show isn't on the server.");
  const ep = (await app.api.call<Json[]>(`/episode`, { query: { seriesId: show.id } })).find((e) => e.seasonNumber === season && e.episodeNumber === episode);
  if (!ep?.episodeFileId) throw new Error("That episode has no file on the server.");
  const file = await app.api.call<Json>(`/episodefile/${ep.episodeFileId}`);
  const h = lastImport(await app.api.call<Json[]>(`/history/series`, { query: { seriesId: show.id } }).catch(() => []), (x) => x.episodeId === ep.id);
  return {
    app: "sonarr",
    label: labelFor(app, { series: show, episode: ep }),
    problems: [reason],
    fileId: file.id,
    seriesId: show.id,
    episodeIds: [ep.id],
    downloadId: h?.downloadId ?? undefined,
    release: file.sceneName || file.relativePath,
    size: Number(file.size ?? 0),
    ref: `show/${tmdbId}`,
  };
}
