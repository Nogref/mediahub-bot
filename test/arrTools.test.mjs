// The AI's Radarr/Sonarr tools: refs, the title_status diagnosis and its Next steps,
// the safe actions members get, the admin-only ones, and the gates around them.
// Radarr/Sonarr are the stateful mock; Seerr is a small fake below.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { startArrMock } from "./mockArr.mjs";
import { fakeConfig, tmpDir } from "./helpers.mjs";
import { Store } from "../dist/core/db.js";
import { setDefaultTimeout } from "../dist/core/http.js";
import { buildServices } from "../dist/services/index.js";
import { buildAdapters } from "../dist/redownload/arr.js";
import { arrTools, parseRef, stuckReason } from "../dist/ai/arrTools.js";
import { LibraryIndex } from "../dist/ai/library.js";

let arr;
let seerr;
const S = { media: {}, search: [] };

function startSeerr() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const p = url.pathname.replace(/^\/seerr\/api\/v1/, "");
    const send = (data) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (p === "/search") return send({ results: S.search });
    const m = p.match(/^\/(movie|tv)\/(\d+)$/);
    if (m) return send(S.media[`${m[1]}/${m[2]}`] ?? { id: Number(m[2]) });
    res.writeHead(404);
    res.end("{}");
  });
  return new Promise((r) =>
    server.listen(0, "127.0.0.1", () => r({ base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((c) => server.close(c)) })),
  );
}

before(async () => {
  arr = await startArrMock();
  seerr = await startSeerr();
  setDefaultTimeout(3000);
});
after(async () => {
  await arr.close();
  await seerr.close();
});
beforeEach(() => {
  arr.reset();
  S.search = [
    { id: 949, mediaType: "movie", title: "Heat", releaseDate: "1995-12-15", mediaInfo: { status: 5 } },
    { id: 348, mediaType: "movie", title: "Alien", releaseDate: "1979-05-25", mediaInfo: { status: 3 } },
    { id: 5000, mediaType: "tv", name: "The Show", firstAirDate: "2020-01-01", mediaInfo: { status: 4 } },
    { id: 1, mediaType: "person", name: "Someone" },
  ];
  S.media = {
    "movie/949": { id: 949, title: "Heat", releaseDate: "1995-12-15", mediaInfo: { status: 5 } },
    "movie/348": {
      id: 348,
      title: "Alien",
      releaseDate: "1979-05-25",
      mediaInfo: {
        status: 3,
        requests: [{ id: 41, status: 2, createdAt: new Date(Date.now() - 3 * 86_400_000).toISOString(), requestedBy: { displayName: "Alice" } }],
      },
    },
    "movie/999": { id: 999, title: "Future Film", releaseDate: "2027-06-01" },
    "movie/111": { id: 111, title: "Nobody Asked", releaseDate: "2001-01-01" },
    "tv/5000": { id: 5000, name: "The Show", firstAirDate: "2020-01-01", externalIds: { tvdbId: 77 }, mediaInfo: { status: 4 } },
  };
});

/** A Plex library for the tools to check (movies and shows as Plex lists them). */
function plexWith({ movies = [], shows = [] } = {}) {
  return new LibraryIndex(
    {
      sections: async () => [
        { key: "1", title: "Movies", type: "movie" },
        { key: "2", title: "TV Shows", type: "show" },
      ],
      libraryAll: async (k) => (k === "1" ? movies : shows),
      search: async () => [],
      children: async () => [
        { index: 1, leafCount: 10 },
        { index: 2, leafCount: 8 },
      ],
    },
    { recheckMs: 0 },
  );
}
const plexMovie = (title, year, tmdb, extra = {}) => ({
  ratingKey: `m${tmdb}`,
  type: "movie",
  title,
  year,
  Guid: [{ id: `tmdb://${tmdb}` }],
  addedAt: Math.floor(Date.now() / 1000) - 3 * 86400,
  Media: [{ videoResolution: "1080" }],
  ...extra,
});

function setup(library) {
  const cfg = fakeConfig({
    radarr: { url: `${arr.base}/radarr`, apiKey: "rk" },
    sonarr: { url: `${arr.base}/sonarr`, apiKey: "rk" },
    seerr: { url: `${seerr.base}/seerr`, apiKey: "k", attributeUsers: false },
  });
  const store = new Store(tmpDir());
  const a = buildAdapters(cfg);
  const tools = arrTools({ seerr: buildServices(cfg).seerr, radarr: a.radarr.api, sonarr: a.sonarr.api, store, library, name: async (id) => `Name-${id}` });
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  const member = { admin: false, convId: "c1", userId: "u1" };
  const admin = { admin: true, convId: "c2", userId: "admin1" };
  const run = (name, args, ctx = member) => byName[name].run(args, ctx);
  return { store, tools, byName, run, member, admin };
}
const commands = () => arr.state.commands.map(({ id: _id, ...c }) => c);

test("refs: forgiving parsing, clear error otherwise", () => {
  assert.deepEqual(parseRef("movie/438631"), { kind: "movie", tmdbId: 438631 });
  assert.deepEqual(parseRef("show/1399"), { kind: "show", tmdbId: 1399 });
  assert.deepEqual(parseRef("tv:tmdb:1399"), { kind: "show", tmdbId: 1399 });
  assert.throws(() => parseRef("Dune"), /isn't a ref\. Refs look like movie\/438631 or show\/1399: get one with find_title/);
});

test("find_title: refs and a one-line status for each match, then where to go next", async () => {
  const env = setup();
  const out = await env.run("find_title", { query: "heat" });
  assert.match(out, /1\. Heat \(1995\) · movie · ref movie\/949 · on Plex/);
  assert.match(out, /2\. Alien \(1979\) · movie · ref movie\/348 · requested, on its way/);
  assert.match(out, /3\. The Show \(2020\) · show · ref show\/5000 · partly on Plex/);
  assert.doesNotMatch(out, /Someone/);
  assert.match(out, /Next: title_status \{"ref":"<ref>"\}/);
  assert.doesNotMatch(await env.run("find_title", { query: "x", type: "show" }), /movie\//);
});

test("title_status, movie: requested but nothing found → who asked, the diagnosis, and the exact next calls", async () => {
  const env = setup();
  env.store.addRequest({ discordUserId: "u7", kind: "movie", target: "seerr", title: "Alien", year: 1979, tmdbId: 348 });
  const out = await env.run("title_status", { ref: "movie/348" });
  assert.match(out, /^Alien \(1979\) · movie · ref movie\/348/);
  assert.match(out, /Seerr request #41 by Alice, 3 days ago · approved/);
  assert.match(out, /The bot is keeping a live tracker for: Name-u7/);
  assert.match(out, /Radarr: in Radarr \(id 2\) · monitored · out/);
  assert.match(out, /Download queue: nothing downloading\./);
  assert.match(out, /Diagnosis: No copy has been found yet\./);
  assert.match(out, /Next:\n• search_again \{"ref":"movie\/348"\}: look for a copy now\./);
  assert.doesNotMatch(out, /list_releases/, "admin-only tools aren't suggested to members");
  assert.match(await env.run("title_status", { ref: "movie/348" }, env.admin), /list_releases \{"ref":"movie\/348"\}/);
});

test("title_status, movie: a stuck download is spotted and retry_download is suggested with its queue_id", async () => {
  const env = setup();
  arr.state.queue.push({
    id: 900,
    app: "radarr",
    movieId: 2,
    downloadId: "D1",
    title: "Alien.1979.1080p-X",
    size: 100,
    sizeleft: 0,
    status: "completed",
    trackedDownloadState: "importBlocked",
    trackedDownloadStatus: "warning",
    statusMessages: [{ messages: ["No files found are eligible for import"] }],
  });
  const out = await env.run("title_status", { ref: "movie/348" });
  assert.match(
    out,
    /• queue_id 900 · Alien \(1979\) · 100% · importBlocked · "Alien\.1979\.1080p-X"\n  ⚠ STUCK: downloaded but can't be imported: No files found are eligible for import/,
  );
  assert.match(out, /Diagnosis: The download is stuck: downloaded but can't be imported/);
  assert.match(out, /retry_download \{"ref":"movie\/348","queue_id":900\}/);
});

test("title_status, movie: on Plex, not out yet, not monitored, and nobody asked", async () => {
  const env = setup();
  assert.match(
    await env.run("title_status", { ref: "movie/949" }),
    /File: Bluray-1080p, 7\.5 GB, "Heat\.1995\.1080p\.BluRay\.x264-OLD"[\s\S]*Diagnosis: It's downloaded and on Plex\.[\s\S]*redownload_start/,
  );
  assert.match(await env.run("title_status", { ref: "movie/999" }), /Diagnosis: It isn't out to watch at home yet \(digital release 2027-06-01\)/);
  arr.state.movies[1].monitored = false;
  const unmon = await env.run("title_status", { ref: "movie/348" });
  assert.match(unmon, /NOT monitored[\s\S]*Diagnosis: Radarr isn't watching for it \(not monitored\)[\s\S]*Only an admin can turn monitoring on/);
  assert.match(await env.run("title_status", { ref: "movie/348" }, env.admin), /set_monitored \{"ref":"movie\/348","monitored":true\}, then search_again/);
  assert.match(
    await env.run("title_status", { ref: "movie/111" }),
    /Radarr: not in Radarr\.[\s\S]*Nobody has asked for it yet\.[\s\S]*request_movie \{"query":"Nobody Asked"\}/,
  );
});

test("title_status, show: per-season counts, the missing episodes of a season, and season-level next steps", async () => {
  const env = setup();
  const out = await env.run("title_status", { ref: "show/5000", season: 1 });
  assert.match(out, /Sonarr: in Sonarr \(id 5\) · monitored · continuing/);
  assert.match(out, /• Season 1: 2\/3 aired episodes downloaded, 1 still to air \(next S01E04 in \d+ days\)\n  Missing: S01E03/);
  assert.match(out, /• Season 2: 0\/2 aired episodes downloaded/);
  assert.match(out, /Diagnosis: Season 1: 1 aired episode missing and not downloading\./);
  assert.match(out, /search_again \{"ref":"show\/5000","season":1\}/);
  assert.match(out, /Or missing \{"title":"The Show","season":1\}: the bot's \/missing/);
  const all = await env.run("title_status", { ref: "show/5000" });
  assert.match(all, /Season 2: 2 aired episodes missing/);
});

test("search_again: the right search per movie, season and episode; members get a cooldown, admins don't", async () => {
  const env = setup();
  assert.match(
    await env.run("search_again", { ref: "movie/348" }),
    /Started a search for Alien \(1979\)\. It takes a minute or two; then title_status \{"ref":"movie\/348"\}/,
  );
  await assert.rejects(env.run("search_again", { ref: "movie/348" }), /already searched for this/);
  await env.run("search_again", { ref: "movie/348" }, env.admin);
  await env.run("search_again", { ref: "show/5000", season: 2 });
  await env.run("search_again", { ref: "show/5000", season: 1, episode: 3 });
  await env.run("search_again", { ref: "show/5000" });
  assert.deepEqual(commands(), [
    { name: "MoviesSearch", movieIds: [2] },
    { name: "MoviesSearch", movieIds: [2] },
    { name: "SeasonSearch", seriesId: 5, seasonNumber: 2 },
    { name: "EpisodeSearch", episodeIds: [503] },
    { name: "SeriesSearch", seriesId: 5 },
  ]);
  await assert.rejects(env.run("search_again", { ref: "movie/949" }), /already downloaded\. To replace a bad copy, use redownload_start/);
  await assert.rejects(env.run("search_again", { ref: "show/5000", season: 1, episode: 1 }, env.admin), /S01E01 is already downloaded/);
  await assert.rejects(env.run("search_again", { ref: "movie/111" }), /isn't in Radarr\. If nobody asked for it yet: request_movie/);
});

test("retry_download: members can only retry a download that's really stuck; it's removed, blocked and searched again", async () => {
  const env = setup();
  arr.state.queue.push({
    id: 901,
    app: "radarr",
    movieId: 2,
    downloadId: "D2",
    title: "Alien.OK",
    size: 100,
    sizeleft: 40,
    status: "downloading",
    trackedDownloadStatus: "ok",
    trackedDownloadState: "downloading",
    estimatedCompletionTime: new Date(Date.now() + 600_000).toISOString(),
  });
  await assert.rejects(
    env.run("retry_download", { ref: "movie/348", queue_id: 901 }),
    /That download is going fine \(60%, done in 10 minutes\), so I left it alone\./,
  );
  arr.state.queue[0].trackedDownloadStatus = "warning";
  arr.state.queue[0].statusMessages = [{ messages: ["The download is stalled with no connections"] }];
  const out = await env.run("retry_download", { ref: "movie/348", queue_id: 901 });
  assert.match(out, /Removed the stuck download "Alien\.OK" and blocked that release/);
  const del = arr.calls.find((c) => c.method === "DELETE" && c.path.endsWith("/queue/901"));
  assert.deepEqual(del.query, { removeFromClient: "true", blocklist: "true", skipRedownload: "false" });
  assert.deepEqual(commands(), [{ name: "MoviesSearch", movieIds: [2] }]);
  await assert.rejects(env.run("retry_download", { ref: "movie/348", queue_id: 901 }), /isn't in the queue any more; it may have finished/);
  assert.equal(
    stuckReason({ status: "downloading", sizeleft: 5, added: new Date(Date.now() - 13 * 3_600_000).toISOString() }),
    "no progress, added 13 hours ago",
  );
});

test("admins: list_releases (best first, with why each would be skipped), then grab_release by its short id", async () => {
  const env = setup();
  const out = await env.run("list_releases", { ref: "movie/949" }, env.admin);
  assert.match(out, /^7 releases for Heat \(1995\) \(best first, top 10\):/);
  assert.match(out, /• r1 · ✅ acceptable · "Heat\.1995\.1080p\.BluRay\.x264-GOOD"|• r1 · ⛔/);
  assert.match(out, /⛔ skipped \(Not wanted in profile\) · "Heat\.1995\.2160p\.REMUX-BIG"/);
  assert.match(out, /Next: grab_release \{"release":"r1"\}/);
  const r1 = /• r1 · [^"]*"([^"]+)"/.exec(out)[1];
  assert.match(await env.run("grab_release", { release: "r1" }, env.admin), new RegExp(`Sent "${r1.replace(/\./g, "\\.")}" to the download client`));
  assert.equal(arr.calls.find((c) => c.method === "POST" && c.path.endsWith("/release")).body.guid, `guid-${r1}`);
  await assert.rejects(env.run("grab_release", { release: "r9" }, { ...env.admin, convId: "other" }), /Run list_releases first/);
  await assert.rejects(env.run("list_releases", { ref: "show/5000" }, env.admin), /Give a season/);
});

test("admins: set_monitored for a movie and a show's season; remove_download", async () => {
  const env = setup();
  arr.state.movies[1].monitored = false;
  assert.match(
    await env.run("set_monitored", { ref: "movie/348", monitored: true }, env.admin),
    /Alien \(1979\) is now monitored\. Next: search_again \{"ref":"movie\/348"\}/,
  );
  assert.equal(arr.state.movies[1].monitored, true);
  await env.run("set_monitored", { ref: "show/5000", season: 2, monitored: false }, env.admin);
  assert.deepEqual(arr.state.series[0].seasons, [
    { seasonNumber: 1, monitored: true },
    { seasonNumber: 2, monitored: false },
  ]);
  arr.state.queue.push({ id: 902, app: "radarr", movieId: 2, downloadId: "D3", title: "Alien.Bad", size: 100, sizeleft: 100, status: "downloading" });
  assert.match(
    await env.run("remove_download", { ref: "movie/348", queue_id: 902, blocklist: true, search: true }, env.admin),
    /Removed "Alien\.Bad" and blocked that release, and started a search/,
  );
});

test("downloads, upcoming and recent_activity give the big picture with refs", async () => {
  const env = setup();
  arr.state.queue.push({
    id: 903,
    app: "radarr",
    movieId: 2,
    downloadId: "D4",
    title: "Alien.1979",
    size: 100,
    sizeleft: 25,
    status: "downloading",
    trackedDownloadStatus: "ok",
  });
  arr.state.queue.push({
    id: 904,
    app: "sonarr",
    seriesId: 5,
    episodeId: 601,
    downloadId: "PACK",
    title: "The.Show.S02",
    size: 100,
    sizeleft: 100,
    status: "warning",
    trackedDownloadStatus: "warning",
    statusMessages: [{ messages: ["stalled"] }],
  });
  arr.state.queue.push({
    id: 905,
    app: "sonarr",
    seriesId: 5,
    episodeId: 602,
    downloadId: "PACK",
    title: "The.Show.S02",
    size: 100,
    sizeleft: 100,
    status: "warning",
    trackedDownloadStatus: "warning",
  });
  const dl = await env.run("downloads", {});
  assert.match(dl, /^2 downloads, 1 stuck:/);
  assert.match(dl, /queue_id 903 · Alien \(1979\) · 75% · "Alien\.1979" · ref movie\/348/);
  assert.match(
    dl,
    /queue_id 904 · The Show S02 \(2 episodes\) · 0% · "The\.Show\.S02"\n  ⚠ STUCK: the download client reports a problem: stalled · ref show\/5000/,
  );
  arr.state.episodes.push({
    id: 801,
    seriesId: 5,
    seasonNumber: 3,
    episodeNumber: 1,
    title: "Soon",
    hasFile: false,
    airDateUtc: new Date(Date.now() + 2 * 86_400_000).toISOString(),
  });
  arr.state.movies[2].digitalRelease = new Date(Date.now() + 3 * 86_400_000).toISOString();
  const up = await env.run("upcoming", { days: 7 });
  assert.match(up, /The Show S03E01 "Soon" · ref show\/5000\n• \d{4}-\d\d-\d\d · Future Film \(2027\) digital release · ref movie\/999/);
  arr.state.history.push({
    id: 99,
    eventType: "downloadFailed",
    date: new Date(Date.now() - 3_600_000).toISOString(),
    sourceTitle: "Alien.Broken",
    movieId: 2,
    data: { message: "Download client error" },
  });
  const act = await env.run("recent_activity", { hours: 24, problems_only: true });
  assert.match(act, /• 1 hour ago · download failed · Alien \(1979\) · ref movie\/348 · Download client error/);
});

// ---- Plex itself is the answer to "do we have it?" ------------------------------------

test("find_title checks Plex's own library: ✅ on Plex even when Seerr says otherwise, and the reverse", async () => {
  S.search.push({ id: 111, mediaType: "movie", title: "Nobody Asked", releaseDate: "2001-01-01" });
  const env = setup(plexWith({ movies: [plexMovie("Heat", 1995, 949), plexMovie("Heat", 1986, 9999), plexMovie("Nobody Asked", 2001, 111)] }));
  const out = await env.run("find_title", { query: "heat" });
  assert.match(out, /1\. Heat \(1995\) · movie · ref movie\/949 · ✅ on Plex \(Movies, 1080p, added 3 days ago\)/);
  assert.match(out, /2\. Alien \(1979\) · movie · ref movie\/348 · not on Plex; requested, on its way/);
  assert.match(out, /3\. The Show \(2020\) · show · ref show\/5000 · not on Plex \(Seerr thinks it's on Plex, but Plex's library doesn't have it\)/);
  // On Plex but not among Seerr's results.
  assert.match(out, /Also on Plex:\n• Heat \(1986\) · movie · ref movie\/9999 · ✅ on Plex/);
  assert.match(out, /Plex statuses come from Plex's library itself: 3 movies and 0 shows in Movies, TV Shows/);
  // Seerr never heard of it being on Plex: Plex says it is.
  assert.match(await env.run("find_title", { query: "nobody asked" }), /Nobody Asked \(2001\) · movie · ref movie\/111 · ✅ on Plex/);
});

test("title_status takes 'on Plex' from Plex: no request offered for what's already there", async () => {
  const env = setup(
    plexWith({
      movies: [plexMovie("Nobody Asked", 2001, 111)],
      shows: [{ ratingKey: "s77", type: "show", title: "The Show", year: 2020, Guid: [{ id: "tvdb://77" }], childCount: 2, leafCount: 18 }],
    }),
  );
  const movie = await env.run("title_status", { ref: "movie/111" });
  assert.match(movie, /Plex: ✅ on Plex \(Movies, 1080p, added 3 days ago\)/);
  assert.match(movie, /Diagnosis: It's on Plex \(added outside Radarr\)\./);
  assert.doesNotMatch(movie, /request_movie|Nobody has asked/);
  // Seerr says available, Plex doesn't have it.
  const heat = await env.run("title_status", { ref: "movie/949" });
  assert.match(heat, /Plex: ❌ not in Plex's library \(checked by ID and title against 1 movies and 1 shows in Movies, TV Shows\)\. Seerr thinks it's on Plex/);
  assert.match(heat, /library_search \{"query":"Heat"\}/);
  assert.match(heat, /Diagnosis: It's downloaded; Plex should show it after its next library scan\./);
  // A show found by its TVDB id, season by season.
  const show = await env.run("title_status", { ref: "show/5000", season: 3 });
  assert.match(show, /Plex: ✅ on Plex \(TV Shows, 2 seasons, 18 episodes\)/);
  assert.match(show, /On Plex by season: S1 10 eps, S2 8 eps/);
  assert.match(show, /Season 3: not on Plex\./);
});

test("library_search: forgiving matches, loose ones flagged, a clear 'not on Plex' only after checking", async () => {
  const env = setup(plexWith({ movies: [plexMovie("Dune: Part Two", 2024, 693134), plexMovie("Dune", 2021, 438631)], shows: [] }));
  const hit = await env.run("library_search", { query: "dune part 2" });
  assert.match(hit, /^On Plex, matching "dune part 2":\n1\. Dune: Part Two \(2024\) · movie · ref movie\/693134 · ✅ on Plex/);
  assert.match(hit, /Best match: Dune: Part Two \(2024\) is on Plex\. \(Checked 2 movies and 0 shows in Movies, TV Shows\.\)/);
  const none = await env.run("library_search", { query: "breaking bad" });
  assert.match(
    none,
    /^Not on Plex: nothing matches "breaking bad" \(checked 2 movies and 0 shows in Movies, TV Shows just now, plus Plex's own search\)\.\nNext: find_title \{"query":"breaking bad"\}/,
  );
  // A sequel we don't have is never "on Plex".
  const loose = await env.run("library_search", { query: "dune part three" });
  assert.match(loose, /No exact match for "dune part three" on Plex/);
  assert.match(loose, /loose match: check it's the one they mean/);
  assert.match(loose, /None of these is an exact match\. If none is what they meant, it isn't on Plex/);
  assert.match(await env.run("library_search", { query: "dun" }), /Closest: Dune \(2021\), not an exact title match/);
  const season = await env.run("library_search", { query: "dune season 2" });
  assert.match(season, /For season 2: title_status \{"ref":"movie\/438631","season":2\}/);
  // Without Plex, these tools aren't offered at all.
  assert.ok(!setup().tools.some((t) => t.name === "library_search" || t.name === "recently_added"));
});
