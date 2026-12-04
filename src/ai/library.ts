/**
 * What's actually on Plex, for the AI's "do we have it?" answers. Plex is the
 * source of truth (not Seerr's status, which can lag or be wrong): the bot
 * keeps an index of every movie and show with the TMDB/TVDB/IMDb IDs Plex
 * stores, and matches titles forgivingly (accents, punctuation, a leading
 * "The", "Part 2" vs "Part Two" vs "Part II", the year in the query).
 *
 * Before ever saying something isn't on Plex, a search refreshes a stale
 * index and asks Plex's own search as a second opinion.
 */
import type { PlexClient, PlexMeta } from "../services/plex.js";

export interface LibItem {
  kind: "movie" | "show";
  ratingKey: string;
  title: string;
  year?: number;
  /** Library names, e.g. "Movies, 4K Movies" when it's in both. */
  library: string;
  tmdbId?: number;
  tvdbId?: number;
  imdbId?: string;
  addedAt?: number;
  /** Movies: 4k / 1080 / 720 / sd. */
  resolution?: string;
  /** Shows. */
  seasons?: number;
  episodes?: number;
  /** Normalized titles (title, original title, sort title). */
  names: string[];
  /** Plex's poster path (for PlexClient.poster). */
  thumb?: string;
  /** For "what should I watch?". */
  genres?: string[];
  /** Movies: running time; shows: a typical episode (ms). */
  duration?: number;
  /** Audience (or critic) rating out of 10. */
  rating?: number;
  contentRating?: string;
  summary?: string;
}

const NUMBER_WORDS: Record<string, string> = Object.fromEntries(
  [
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "ten",
    "eleven",
    "twelve",
    "thirteen",
    "fourteen",
    "fifteen",
    "sixteen",
    "seventeen",
    "eighteen",
    "nineteen",
    "twenty",
  ].map((w, k) => [w, String(k + 1)]),
);
const ROMAN: Record<string, string> = { ii: "2", iii: "3", iv: "4", v: "5", vi: "6", vii: "7", viii: "8", ix: "9", x: "10" };
const ARTICLES = new Set(["the", "a", "an"]);

/** "The Lord of the Rings: The Two Towers" → "lord of the rings the 2 towers". */
export function normalize(s: string): string {
  const words = s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .map((w, k) => NUMBER_WORDS[w] ?? (k > 0 ? ROMAN[w] : undefined) ?? w);
  while (words.length > 1 && ARTICLES.has(words[0]!)) words.shift();
  return words.join(" ");
}

/** Splits a trailing or bracketed year off a query: "dune (2021)" → { text: "dune", year: 2021 }. */
export function splitYear(q: string): { text: string; year?: number } {
  const m = /^(.*?)[\s(]*((?:19|20)\d\d)\)?\s*$/.exec(q.trim());
  if (m && m[1]!.trim()) return { text: m[1]!.trim(), year: Number(m[2]) };
  return { text: q.trim() };
}

function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  const t = s.replace(/ /g, "");
  for (let i = 0; i < t.length - 1; i++) m.set(t.slice(i, i + 2), (m.get(t.slice(i, i + 2)) ?? 0) + 1);
  return m;
}

/** Dice similarity on character pairs (0…1): survives typos and small word changes. */
export function similarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const x = bigrams(a);
  const y = bigrams(b);
  let both = 0;
  for (const [k, n] of x) both += Math.min(n, y.get(k) ?? 0);
  const total = [...x.values()].reduce((s, n) => s + n, 0) + [...y.values()].reduce((s, n) => s + n, 0);
  return total ? (2 * both) / total : 0;
}

const numbers = (s: string) => s.split(" ").filter((w) => /^\d+$/.test(w));

/**
 * How well a normalized query matches one normalized name (0…1). Numbers must
 * agree: "toy story 3" is never a close match for "Toy Story 4".
 */
export function nameScore(q: string, name: string): number {
  if (!q || !name) return 0;
  if (q === name) return 1;
  const qn = numbers(q);
  const nn = numbers(name);
  const raw = textScore(q, name);
  if (qn.some((n) => !nn.includes(n))) return Math.min(raw, 0.6);
  if (nn.some((n) => !qn.includes(n))) return Math.min(raw, 0.84);
  return raw;
}

function textScore(q: string, name: string): number {
  const qw = q.split(" ");
  const nw = name.split(" ");
  const sim = similarity(q, name);
  // Every query word is a word of the title ("dune 2" → "dune part 2"), or starts one ("spider" → "spiderman").
  const exact = qw.every((w) => nw.includes(w));
  if (exact) return Math.max(sim, 0.75 + 0.2 * (qw.length / nw.length));
  const prefix = qw.every((w) => nw.some((n) => n === w || (w.length >= 3 && n.startsWith(w))));
  if (prefix) return Math.max(sim, 0.65 + 0.2 * (qw.length / nw.length));
  // Words run together or split differently: "spiderverse", "walle", "x men".
  const qj = q.replace(/ /g, "");
  const nj = name.replace(/ /g, "");
  if (qj === nj) return 0.97;
  if (qj.length >= 6 && nj.includes(qj)) return Math.max(sim, 0.8);
  if (name.includes(q) && q.length >= 4) return Math.max(sim, 0.7);
  return sim;
}

function ids(m: PlexMeta): Pick<LibItem, "tmdbId" | "tvdbId" | "imdbId"> {
  const out: Pick<LibItem, "tmdbId" | "tvdbId" | "imdbId"> = {};
  const all = [...(m.Guid ?? []).map((g) => g.id), m.guid ?? ""];
  for (const g of all) {
    let x: RegExpExecArray | null;
    if ((x = /^tmdb:\/\/(\d+)/.exec(g) ?? /themoviedb:\/\/(\d+)/.exec(g))) out.tmdbId ??= Number(x[1]);
    else if ((x = /^tvdb:\/\/(\d+)/.exec(g) ?? /thetvdb:\/\/(\d+)/.exec(g))) out.tvdbId ??= Number(x[1]);
    else if ((x = /(tt\d+)/.exec(g))) out.imdbId ??= x[1];
  }
  return out;
}

export function toItem(m: PlexMeta, kind: "movie" | "show", library: string): LibItem {
  const names = [...new Set([m.title, m.originalTitle, m.titleSort].filter((x): x is string => Boolean(x)).map(normalize))];
  return {
    kind,
    ratingKey: String(m.ratingKey),
    title: m.title,
    year: m.year,
    library,
    ...ids(m),
    addedAt: m.addedAt ? m.addedAt * 1000 : undefined,
    resolution: m.Media?.[0]?.videoResolution,
    seasons: kind === "show" ? m.childCount : undefined,
    episodes: kind === "show" ? m.leafCount : undefined,
    names,
    thumb: m.thumb,
    genres: (m.Genre ?? []).map((g) => g.tag).filter(Boolean),
    duration: m.duration,
    rating: m.audienceRating ?? m.rating,
    contentRating: m.contentRating,
    summary: m.summary ? m.summary.slice(0, 400) : undefined,
  };
}

export interface Match {
  item: LibItem;
  score: number;
  /** Found by Plex's own search rather than by title. */
  viaPlex?: boolean;
}

const RES_ORDER = ["sd", "480", "576", "720", "1080", "4k"];
const rank = (r: string | undefined) => (r ? RES_ORDER.indexOf(r.toLowerCase()) : -1);

const FRESH_MS = 10 * 60_000;
const RECHECK_MS = 60_000;

export class LibraryIndex {
  private items: LibItem[] = [];
  private at = 0;
  private loading?: Promise<void>;
  private libraries: string[] = [];

  private readonly freshMs: number;
  private readonly recheckMs: number;

  constructor(
    private readonly plex: Pick<PlexClient, "sections" | "libraryAll" | "search" | "children">,
    /** How old the index may get before a background re-read, and before a miss re-reads it first. */
    opts: { freshMs?: number; recheckMs?: number } = {},
  ) {
    this.freshMs = opts.freshMs ?? FRESH_MS;
    this.recheckMs = opts.recheckMs ?? RECHECK_MS;
  }

  get loadedAt() {
    return this.at;
  }

  /** Re-reads every movie and show library (at most once a minute unless forced). */
  async refresh(force = false): Promise<void> {
    if (!force && Date.now() - this.at < this.recheckMs) return;
    this.loading ??= (async () => {
      try {
        const sections = (await this.plex.sections()).filter((s) => s.type === "movie" || s.type === "show");
        const next: LibItem[] = [];
        const byId = new Map<string, LibItem>();
        for (const s of sections) {
          const kind = s.type === "movie" ? "movie" : "show";
          for (const m of await this.plex.libraryAll(s.key, kind === "movie" ? 1 : 2)) {
            const item = toItem(m, kind, s.title);
            const key = item.tmdbId
              ? `${kind}:tmdb:${item.tmdbId}`
              : item.tvdbId
                ? `${kind}:tvdb:${item.tvdbId}`
                : item.imdbId
                  ? `${kind}:imdb:${item.imdbId}`
                  : undefined;
            const same = key ? byId.get(key) : undefined;
            if (same) {
              // The same title in two libraries (e.g. Movies and 4K Movies): one entry.
              if (!same.library.split(", ").includes(item.library)) same.library += `, ${item.library}`;
              if (rank(item.resolution) > rank(same.resolution)) same.resolution = item.resolution;
              same.episodes = Math.max(same.episodes ?? 0, item.episodes ?? 0) || undefined;
              same.seasons = Math.max(same.seasons ?? 0, item.seasons ?? 0) || undefined;
              same.addedAt = Math.max(same.addedAt ?? 0, item.addedAt ?? 0) || undefined;
              continue;
            }
            if (key) byId.set(key, item);
            next.push(item);
          }
        }
        this.items = next;
        this.libraries = sections.map((s) => s.title);
        this.at = Date.now();
      } finally {
        this.loading = undefined;
      }
    })();
    return this.loading;
  }

  /** First use waits for the index; after that a stale index is refreshed in the background. */
  private async ready(): Promise<void> {
    if (!this.at) return this.refresh(true);
    if (Date.now() - this.at > this.freshMs) void this.refresh(true).catch(() => undefined);
  }

  /** Newest additions first. */
  async recent(kind?: "movie" | "show", limit = 15): Promise<LibItem[]> {
    await this.ready();
    return this.items
      .filter((i) => (!kind || i.kind === kind) && i.addedAt)
      .sort((a, b) => (b.addedAt ?? 0) - (a.addedAt ?? 0))
      .slice(0, limit);
  }

  /** "1,204 movies and 312 shows in Movies, TV Shows". */
  summary(): string {
    const movies = this.items.filter((i) => i.kind === "movie").length;
    const shows = this.items.length - movies;
    return `${movies} movies and ${shows} shows in ${this.libraries.join(", ") || "no libraries"}`;
  }

  async all(): Promise<LibItem[]> {
    await this.ready();
    return this.items;
  }

  /** By external ID: the exact answer to "is this title on Plex?". */
  async find(kind: "movie" | "show", ids: { tmdbId?: number; tvdbId?: number; imdbId?: string }, title?: string, year?: number): Promise<LibItem | undefined> {
    await this.ready();
    const hit = (list: LibItem[]) =>
      list.find(
        (i) =>
          i.kind === kind && ((ids.tmdbId && i.tmdbId === ids.tmdbId) || (ids.tvdbId && i.tvdbId === ids.tvdbId) || (ids.imdbId && i.imdbId === ids.imdbId)),
      ) ??
      // Items whose agent stored no IDs: an exact title (and year, when known) match.
      // Items Plex has no TMDB id for (older agents store only IMDb/TVDB): the same title and year.
      (title
        ? list.find((i) => i.kind === kind && !i.tmdbId && i.names.includes(normalize(title)) && (!year || !i.year || Math.abs(i.year - year) <= 1))
        : undefined);
    let found = hit(this.items);
    if (!found && Date.now() - this.at >= this.recheckMs) {
      // Not found in a minute-old index: it may have just been added.
      await this.refresh(true);
      found = hit(this.items);
    }
    return found;
  }

  /** Title search, best first. Re-checks (fresh index + Plex's own search) before coming up empty. */
  async search(query: string, kind?: "movie" | "show"): Promise<{ matches: Match[]; checked: string }> {
    await this.ready();
    const { text, year } = splitYear(query);
    const q = normalize(text);
    // "the batman movie", "severance tv show": also try without the ending (a little lower, so "Bee Movie" stays "Bee Movie").
    const bare = q.replace(/ (?:movie|film|tv show|tv series|show|series|tv)$/, "");
    const run = () => {
      const a = this.rank(q, year, kind);
      if (bare === q || !bare || a.some((m) => m.score >= 0.9)) return a;
      for (const m of this.rank(bare, year, kind)) {
        const seen = a.find((x) => x.item === m.item);
        if (!seen) a.push({ ...m, score: m.score - 0.05 });
        else seen.score = Math.max(seen.score, m.score - 0.05);
      }
      return a.sort((x, y) => y.score - x.score);
    };
    let matches = run();
    if (!matches.some((m) => m.score >= 0.85)) {
      await this.refresh();
      matches = run();
      // Plex's own search knows alternate titles ("Se7en", foreign titles) and its own matching.
      const extra = await this.plex.search(text).catch(() => []);
      for (const m of extra) {
        if (m.type !== "movie" && m.type !== "show") continue;
        if (kind && m.type !== kind) continue;
        const fresh = toItem(m, m.type, m.librarySectionTitle ?? "Plex");
        const item = this.items.find((i) => i.ratingKey === fresh.ratingKey || (fresh.tmdbId && i.kind === fresh.kind && i.tmdbId === fresh.tmdbId)) ?? fresh;
        if (matches.some((x) => x.item === item || x.item.ratingKey === item.ratingKey)) continue;
        let score = Math.max(0.6, ...item.names.map((n) => nameScore(q, n)));
        if (year && item.year && item.year !== year) score -= Math.abs(item.year - year) === 1 ? 0 : 0.3;
        if (score >= 0.55) matches.push({ item, score, viaPlex: true });
      }
      matches.sort((a, b) => b.score - a.score);
    }
    return { matches: matches.slice(0, 8), checked: this.summary() };
  }

  private rank(q: string, year: number | undefined, kind?: "movie" | "show"): Match[] {
    const out: Match[] = [];
    for (const item of this.items) {
      if (kind && item.kind !== kind) continue;
      let score = Math.max(...item.names.map((n) => nameScore(q, n)));
      if (score < 0.5) continue;
      if (year && item.year) score += item.year === year ? 0.1 : Math.abs(item.year - year) === 1 ? 0.03 : -0.3;
      if (score >= 0.55) out.push({ item, score });
    }
    return out.sort((a, b) => b.score - a.score || (b.item.year ?? 0) - (a.item.year ?? 0));
  }

  /** Per-season episode counts on Plex for a show. */
  async seasons(item: LibItem): Promise<Array<{ season: number; episodes: number }>> {
    const kids = await this.plex.children(item.ratingKey);
    return kids.filter((k) => typeof k.index === "number").map((k) => ({ season: k.index!, episodes: k.leafCount ?? 0 }));
  }
}

const RES: Record<string, string> = { "4k": "4K", "1080": "1080p", "720": "720p", "480": "480p", sd: "SD" };

/** One line about an item on Plex, e.g. "Dune (2021) · movie · ref movie/438631 · ✅ on Plex (Movies, 4K, added 3 days ago)". */
export function describeItem(i: LibItem, ago: (t: number) => string): string {
  const ref = i.tmdbId ? `ref ${i.kind}/${i.tmdbId}` : "no TMDB id on Plex";
  const what =
    i.kind === "movie"
      ? [i.resolution ? (RES[i.resolution] ?? i.resolution) : ""]
      : [i.seasons ? `${i.seasons} season${i.seasons === 1 ? "" : "s"}` : "", i.episodes ? `${i.episodes} episodes` : ""];
  const extra = [i.library, ...what, i.addedAt ? `added ${ago(i.addedAt)}` : ""].filter(Boolean).join(", ");
  return `${i.title}${i.year ? ` (${i.year})` : ""} · ${i.kind} · ${ref} · ✅ on Plex (${extra})`;
}
