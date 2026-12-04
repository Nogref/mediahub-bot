// "Do we have it?": the Plex library index the AI checks before saying anything isn't on Plex.
// Forgiving title matching, IDs from every Plex agent, one entry per title across libraries,
// a re-read before any "no", and Plex's own search as a second opinion.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { LibraryIndex, normalize, splitYear, describeItem } from "../dist/ai/library.js";
import { cleanQuery } from "../dist/ai/arrTools.js";
import { PlexClient } from "../dist/services/plex.js";

let rk = 100;
const M = (title, year, ids = {}, extra = {}) => ({
  ratingKey: String(rk++),
  type: "movie",
  title,
  year,
  Guid: [ids.tmdb && { id: `tmdb://${ids.tmdb}` }, ids.imdb && { id: `imdb://${ids.imdb}` }, ids.tvdb && { id: `tvdb://${ids.tvdb}` }].filter(Boolean),
  addedAt: 1_700_000_000,
  ...extra,
});
const S = (title, year, ids, extra = {}) => ({ ...M(title, year, ids, extra), type: "show", childCount: 2, leafCount: 18 });

function fakePlex({ movies = [], shows = [], fourK = [], search = [] } = {}) {
  const calls = { libraryAll: 0, search: 0 };
  const plex = {
    calls,
    movies,
    sections: async () => [
      { key: "1", title: "Movies", type: "movie" },
      { key: "2", title: "TV Shows", type: "show" },
      { key: "3", title: "4K Movies", type: "movie" },
      { key: "4", title: "Music", type: "artist" },
    ],
    libraryAll: async (k) => {
      calls.libraryAll++;
      return k === "1" ? plex.movies : k === "2" ? shows : k === "3" ? fourK : [];
    },
    search: async () => {
      calls.search++;
      return search;
    },
    children: async () => [
      { index: 0, leafCount: 2 },
      { index: 1, leafCount: 10 },
      { index: 2, leafCount: 8 },
    ],
  };
  return plex;
}

const LIB = () => {
  const dune2 = M("Dune: Part Two", 2024, { tmdb: 693134 }, { Media: [{ videoResolution: "1080" }] });
  return fakePlex({
    movies: [
      M("Dune", 2021, { tmdb: 438631 }),
      dune2,
      M("Dune", 1984, { tmdb: 841 }),
      M("Dunkirk", 2017, { tmdb: 374720 }),
      M("The Lord of the Rings: The Two Towers", 2002, { tmdb: 121 }),
      M("Spider-Man: Into the Spider-Verse", 2018, { tmdb: 324857 }),
      M("Amélie", 2001, { tmdb: 194 }, { originalTitle: "Le Fabuleux Destin d'Amélie Poulain" }),
      M("Bee Movie", 2007, { tmdb: 5559 }),
      M("Beetlejuice", 1988, { tmdb: 4011 }),
      M("The Truman Show", 1998, { tmdb: 37165 }),
      M("Ocean's Eleven", 2001, { tmdb: 161 }),
      M("Fast & Furious 6", 2013, { tmdb: 82992 }),
      M("The Batman", 2022, { tmdb: 414906 }),
      M("Interstellar", 2014, { tmdb: 157336 }),
      M("WALL·E", 2008, { tmdb: 10681 }),
      M("Up", 2009, { tmdb: 14160 }),
      // An older Plex agent: IMDb only.
      { ...M("Heat", 1995, {}), Guid: [], guid: "com.plexapp.agents.imdb://tt0113277?lang=en" },
    ],
    shows: [
      S("Severance", 2022, { tmdb: 95396, tvdb: 371980 }),
      S("The Office (US)", 2005, { tmdb: 2316 }),
      S("Shōgun", 2024, { tmdb: 126308 }),
      S("Mr. Robot", 2015, { tvdb: 289590 }),
    ],
    fourK: [{ ...dune2, ratingKey: "4k-1", Media: [{ videoResolution: "4k" }] }],
  });
};

test("normalize: accents, punctuation, a leading article, number words and Roman numerals", () => {
  assert.equal(normalize("The Lord of the Rings: The Two Towers"), "lord of the rings the 2 towers");
  assert.equal(normalize("Amélie"), "amelie");
  assert.equal(normalize("Fast & Furious"), "fast and furious");
  assert.equal(normalize("Ocean's Eleven"), "oceans 11");
  assert.equal(normalize("Rocky II"), "rocky 2");
  assert.equal(normalize("II"), "ii", "a lone numeral stays a word");
  assert.equal(normalize("The The"), "the", "never empties a title");
  assert.deepEqual(splitYear("Dune (1984)"), { text: "Dune", year: 1984 });
  assert.deepEqual(splitYear("dune 2021"), { text: "dune", year: 2021 });
  assert.deepEqual(splitYear("2012"), { text: "2012" }, "a title that is a year stays a title");
});

test("cleanQuery: pulls a season out, leaves titles with numbers alone", () => {
  assert.deepEqual(cleanQuery("severance season 2"), { query: "severance", season: 2 });
  assert.deepEqual(cleanQuery('"The Office" S03E04?'), { query: "The Office", season: 3 });
  assert.deepEqual(cleanQuery("Ocean's 11"), { query: "Ocean's 11", season: undefined });
  assert.deepEqual(cleanQuery("Season of the Witch"), { query: "Season of the Witch", season: undefined });
});

test("search: finds what people actually type", async () => {
  const lib = new LibraryIndex(LIB());
  const best = async (q) => (await lib.search(q)).matches[0];
  const cases = {
    "dune part 2": "Dune: Part Two",
    "dune 2": "Dune: Part Two",
    "Dune (1984)": "Dune",
    "two towers": "The Lord of the Rings: The Two Towers",
    spiderverse: "Spider-Man: Into the Spider-Verse",
    amelie: "Amélie",
    "le fabuleux destin d'amelie poulain": "Amélie",
    "bee movie": "Bee Movie",
    "the truman show": "The Truman Show",
    "oceans 11": "Ocean's Eleven",
    "fast and furious 6": "Fast & Furious 6",
    "the batman movie": "The Batman",
    intersteller: "Interstellar",
    walle: "WALL·E",
    up: "Up",
    "the office": "The Office (US)",
    shogun: "Shōgun",
    "mr robot": "Mr. Robot",
    "severance tv show": "Severance",
  };
  for (const [q, title] of Object.entries(cases)) {
    const m = await best(q);
    assert.equal(m?.item.title, title, q);
    assert.ok(m.score >= 0.75, `${q}: ${m.score}`);
  }
  assert.equal((await best("Dune (1984)")).item.year, 1984);
  // Not "Beetlejuice" for "bee movie", and nothing at all for titles we don't have.
  assert.deepEqual(
    (await lib.search("bee movie")).matches.map((m) => m.item.title).filter((t) => t === "Beetlejuice"),
    [],
  );
  assert.equal((await lib.search("breaking bad")).matches.length, 0);
  // Numbers must agree: another sequel is at most a loose match.
  for (const q of ["dune part 3", "dune part three", "fast and furious 7"])
    assert.ok(
      (await lib.search(q)).matches.every((m) => m.score < 0.75),
      q,
    );
  assert.equal((await lib.search("the dark knight")).matches.length, 0);
});

test("one entry per title across libraries; IDs from every Plex agent", async () => {
  const lib = new LibraryIndex(LIB());
  const all = await lib.all();
  const dune2 = all.filter((i) => i.tmdbId === 693134);
  assert.equal(dune2.length, 1);
  assert.equal(dune2[0].library, "Movies, 4K Movies");
  assert.equal(dune2[0].resolution, "4k", "the best copy");
  assert.ok(!all.some((i) => i.library === "Music"), "music libraries aren't indexed");
  assert.equal((await lib.find("movie", { imdbId: "tt0113277" })).title, "Heat");
  assert.equal((await lib.find("movie", { tmdbId: 949 }, "Heat", 1995)).title, "Heat", "no TMDB id on Plex: same title and year");
  assert.equal(await lib.find("movie", { tmdbId: 949 }, "Heat", 2010), undefined, "…but not a different year");
  assert.equal((await lib.find("show", { tvdbId: 289590 })).title, "Mr. Robot");
  assert.equal(await lib.find("movie", { tmdbId: 95396 }), undefined, "kinds don't mix");
  assert.match(
    describeItem(dune2[0], () => "3 days ago"),
    /^Dune: Part Two \(2024\) · movie · ref movie\/693134 · ✅ on Plex \(Movies, 4K Movies, 4K, added 3 days ago\)$/,
  );
});

test("before saying no, the index is re-read and Plex's own search is asked", async () => {
  const plex = LIB();
  plex.calls.libraryAll = 0;
  const lib = new LibraryIndex(plex, { recheckMs: 0 });
  await lib.all();
  const reads = plex.calls.libraryAll;
  // Added to Plex a moment ago.
  plex.movies = [...plex.movies, M("Anora", 2024, { tmdb: 1064213 })];
  assert.equal((await lib.find("movie", { tmdbId: 1064213 })).title, "Anora");
  assert.ok(plex.calls.libraryAll > reads, "a miss re-reads the library");
  // A title only Plex's search knows (an alternate title).
  plex.search = async () => [{ ratingKey: "900", type: "movie", title: "Se7en", year: 1995, librarySectionTitle: "Movies" }];
  const r = await lib.search("seven");
  assert.equal(r.matches[0].item.title, "Se7en");
  assert.equal(r.matches[0].viaPlex, true);
  // A fresh index answers "yes" without re-reading.
  const lib2 = new LibraryIndex(plex);
  await lib2.all();
  const before = plex.calls.libraryAll;
  await lib2.search("dune");
  assert.equal(plex.calls.libraryAll, before);
});

test("recently added, newest first", async () => {
  const plex = LIB();
  plex.movies[3].addedAt = 1_800_000_000;
  const lib = new LibraryIndex(plex);
  assert.equal((await lib.recent())[0].title, "Dunkirk");
  assert.ok((await lib.recent("show")).every((i) => i.kind === "show"));
  assert.match(lib.summary(), /^17 movies and 4 shows in Movies, TV Shows, 4K Movies$/);
});

test("PlexClient reads big libraries page by page, with external IDs", async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    seen.push(Object.fromEntries(url.searchParams));
    const start = Number(url.searchParams.get("X-Plex-Container-Start"));
    const size = Number(url.searchParams.get("X-Plex-Container-Size"));
    const total = 2500;
    const items = Array.from({ length: Math.max(0, Math.min(size, total - start)) }, (_, k) => ({ ratingKey: String(start + k), title: `T${start + k}` }));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ MediaContainer: { size: items.length, totalSize: total, Metadata: items } }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const plex = new PlexClient({ url: `http://127.0.0.1:${server.address().port}`, token: "t", movieLibraries: [] });
    const all = await plex.libraryAll("1", 1);
    assert.equal(all.length, 2500);
    assert.equal(seen.length, 3);
    assert.equal(seen[0].includeGuids, "1");
    assert.equal(seen[0].type, "1");
  } finally {
    server.close();
  }
});
