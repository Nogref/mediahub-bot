/**
 * "What should I watch?": picks from what's on Plex by mood ("something
 * funny", "scary", "light"), genre, length, movie or show, or "like <a title>".
 * Good ratings and a matching genre score higher, with some chance mixed in so
 * asking again gives new picks.
 */
import type { LibItem } from "./library.js";

/** Plain words → the genres Plex uses (matched loosely: "sci-fi" finds "Sci-Fi & Fantasy"). */
const MOODS: Array<[RegExp, string[]]> = [
  [/funn|laugh|comed|silly|hilari|goofy/, ["comedy"]],
  [/scar|horror|creep|spook|terrif|fright/, ["horror", "thriller"]],
  [/light|easy|chill|cozy|cosy|feel.?good|relax|wholesome|happy|fun\b/, ["comedy", "family", "animation", "romance"]],
  [/action|exciting|adrenal|explos|fight|fast/, ["action", "adventure"]],
  [/sad|cry|tear|emotional|moving|heart/, ["drama", "romance"]],
  [/mind|smart|think|twist|puzzl|clever|trippy/, ["science fiction", "sci-fi", "mystery", "thriller"]],
  [/roman|date|love/, ["romance"]],
  [/kid|family|child/, ["family", "animation", "kids", "children"]],
  [/docu|true.?stor|real.?life|learn/, ["documentary", "history", "biography"]],
  [/epic|fantasy|magic|dragon/, ["fantasy", "adventure"]],
  [/dark|crime|gritty|heist|gangster|mafia/, ["crime", "thriller"]],
  [/space|sci|future|alien|robot/, ["science fiction", "sci-fi"]],
  [/war\b|histor|period/, ["war", "history"]],
  [/music|sing|dance/, ["music", "musical"]],
  [/anim|cartoon|anime/, ["animation", "anime"]],
  [/myster|whodunn?it|detective/, ["mystery", "crime"]],
  [/western|cowboy/, ["western"]],
];
const KID_SAFE = /^(G|PG|TV-Y|TV-Y7|TV-Y7-FV|TV-G|TV-PG|U|0|6|7|NR)$/i;

export interface WatchQuery {
  kind?: "movie" | "show";
  mood?: string;
  genre?: string;
  maxMinutes?: number;
  /** A title they liked: picks share its genres. */
  like?: LibItem;
  /** "Title (Year)" labels already shown. */
  exclude?: string[];
  count?: number;
  /** For tests. */
  random?: () => number;
}

export const labelOf = (i: Pick<LibItem, "title" | "year">) => `${i.title}${i.year ? ` (${i.year})` : ""}`;

/** The genres a mood, genre words and a liked title point to. */
export function wantedGenres(q: Pick<WatchQuery, "mood" | "genre" | "like">): string[] {
  const words = `${q.mood ?? ""} ${q.genre ?? ""}`.toLowerCase();
  const out = new Set<string>();
  for (const [re, genres] of MOODS) if (re.test(words)) genres.forEach((g) => out.add(g));
  for (const g of (q.genre ?? "")
    .toLowerCase()
    .split(/,|\/| and | or /)
    .map((x) => x.trim())
    .filter((x) => x.length > 2))
    out.add(g);
  for (const g of q.like?.genres ?? []) out.add(g.toLowerCase());
  return [...out];
}

function genreHits(item: LibItem, wanted: string[]): number {
  const have = (item.genres ?? []).map((g) => g.toLowerCase());
  return wanted.filter((w) => have.some((g) => g.includes(w) || w.includes(g))).length;
}

export function pickToWatch(items: LibItem[], q: WatchQuery): Array<{ item: LibItem; hits: number }> {
  const rand = q.random ?? Math.random;
  const wanted = wantedGenres(q);
  const kids = /kid|family|child/.test(`${q.mood ?? ""} ${q.genre ?? ""}`.toLowerCase());
  const skip = new Set((q.exclude ?? []).map((x) => x.toLowerCase()));
  const scored: Array<{ item: LibItem; hits: number; score: number }> = [];
  for (const item of items) {
    if (q.kind && item.kind !== q.kind) continue;
    if (q.like && item.ratingKey === q.like.ratingKey) continue;
    if (skip.has(labelOf(item).toLowerCase())) continue;
    if (q.maxMinutes && item.duration && item.duration > q.maxMinutes * 60_000) continue;
    if (kids && item.contentRating && !KID_SAFE.test(item.contentRating)) continue;
    const hits = wanted.length ? genreHits(item, wanted) : 0;
    if (wanted.length && !hits) continue;
    const rating = item.rating ?? 6;
    scored.push({ item, hits, score: hits * 2.5 + rating / 1.5 + rand() * 3 });
  }
  scored.sort((a, b) => b.score - a.score);
  const out: Array<{ item: LibItem; hits: number }> = [];
  const seen = new Set<string>();
  for (const s of scored) {
    const key = s.item.title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ item: s.item, hits: s.hits });
    if (out.length >= (q.count ?? 5)) break;
  }
  return out;
}

export function runtime(ms: number | undefined): string {
  if (!ms) return "";
  const m = Math.round(ms / 60_000);
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
}

/** "funny · under 2 hours · movies" for headings. */
export function describeQuery(q: WatchQuery): string {
  return [
    q.mood,
    q.genre,
    q.like ? `like ${labelOf(q.like)}` : "",
    q.maxMinutes ? `under ${runtime(q.maxMinutes * 60_000)}` : "",
    q.kind === "movie" ? "movies" : q.kind === "show" ? "shows" : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
