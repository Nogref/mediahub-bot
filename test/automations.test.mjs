// Automations (queue doctor, bad files, missing search, health watch), the
// outbox (email + ntfy) and running without Discord.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Store } from "../dist/core/db.js";
import { arrApps } from "../dist/auto/arr.js";
import { diagnose, groupQueue, QueueDoctor } from "../dist/auto/queueDoctor.js";
import { audioLanguages, BadFileCheck, inspect, replaceFile, runtimeSeconds } from "../dist/auto/badFiles.js";
import { MissingFiller, backoff } from "../dist/auto/missingFiller.js";
import { CleanuparrWatch } from "../dist/auto/cleanuparrWatch.js";
import { cleanuparrEvent } from "../dist/webhooks/cleanuparr.js";
import { HealthWatch, arrProblems, diskProblems } from "../dist/auto/health.js";
import { Approvals } from "../dist/auto/approvals.js";
import { parseVerdict } from "../dist/auto/aiJobs.js";
import { AutoRunner, claim, claimedBy } from "../dist/auto/runner.js";
import { Outbox, noteFromPayload, discordText, mdHtml, setOutbox } from "../dist/notify/outbox.js";
import { dm, setPersonalRelay } from "../dist/core/discord.js";
import { automations } from "../dist/modules/automations.js";
import { notifySettings } from "../dist/modules/notifySettings.js";
import { fakeClient, fakeConfig, tmpDir } from "./helpers.mjs";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (ms) => new Date(ms).toISOString();

// ---- a small fake of Radarr, Sonarr, Plex and ntfy ------------------------------------------

let server;
let base;
let S;
function reset() {
  S = {
    calls: [],
    radarr: { queue: [], history: [], movies: {}, health: [], disk: [], manual: {}, histMovie: [], byDownload: {} },
    sonarr: { queue: [], history: [], episodes: {}, files: {}, series: {}, health: [], disk: [], missing: [], histSeries: [], byDownload: {} },
    plex: { mappingState: "mapped" },
    ntfy: [],
  };
}
reset();

function json(res, code, body) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body ?? {}));
}

before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const u = new URL(req.url, "http://x");
      const body = raw ? JSON.parse(raw) : undefined;
      const call = { method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), body };
      S.calls.push(call);
      const [, app, , , ...rest] = u.pathname.split("/");
      const p = "/" + rest.join("/");
      if (app === "ntfy") {
        S.ntfy.push({ ...body, auth: req.headers.authorization });
        return json(res, 200, { id: "n1" });
      }
      if (app === "plex") return json(res, 200, { MyPlex: S.plex });
      const st = S[app];
      if (!st) return json(res, 404, {});
      if (req.method === "GET" && p === "/queue") return json(res, 200, { records: st.queue });
      if (req.method === "DELETE" && p.startsWith("/queue/")) {
        const ids = p === "/queue/bulk" ? body.ids : [Number(p.split("/")[2])];
        st.queue = st.queue.filter((q) => !ids.includes(q.id));
        return json(res, 200, {});
      }
      if (req.method === "POST" && p === "/command") return json(res, 201, { id: 1, name: body.name });
      if (req.method === "GET" && p === "/manualimport") return json(res, 200, st.manual[u.searchParams.get("downloadId")] ?? []);
      if (req.method === "GET" && p === "/history/since") return json(res, 200, st.history);
      if (req.method === "GET" && p === "/history") return json(res, 200, { records: st.byDownload[u.searchParams.get("downloadId")] ?? [] });
      if (req.method === "GET" && p === "/history/movie") return json(res, 200, st.histMovie);
      if (req.method === "GET" && p === "/history/series") return json(res, 200, st.histSeries);
      if (req.method === "POST" && p.startsWith("/history/failed/")) return json(res, 200, {});
      if (req.method === "GET" && p.startsWith("/movie/")) return json(res, 200, st.movies[p.split("/")[2]] ?? {});
      if (req.method === "GET" && p === "/movie") return json(res, 200, Object.values(st.movies));
      if (req.method === "DELETE" && p.startsWith("/moviefile/")) {
        for (const m of Object.values(st.movies)) if (m.movieFile?.id === Number(p.split("/")[2])) delete m.movieFile;
        return json(res, 200, {});
      }
      if (req.method === "GET" && p.startsWith("/episode/")) return json(res, 200, st.episodes[p.split("/")[2]] ?? {});
      if (req.method === "GET" && p.startsWith("/episodefile/")) {
        const f = st.files[p.split("/")[2]];
        return f ? json(res, 200, f) : json(res, 404, { message: "not found" });
      }
      if (req.method === "DELETE" && p.startsWith("/episodefile/")) {
        delete st.files[p.split("/")[2]];
        return json(res, 200, {});
      }
      if (req.method === "GET" && p.startsWith("/series/")) return json(res, 200, st.series[p.split("/")[2]] ?? {});
      if (req.method === "GET" && p === "/wanted/missing") return json(res, 200, { records: st.missing });
      if (req.method === "GET" && p === "/health") return json(res, 200, st.health);
      if (req.method === "GET" && p === "/diskspace") return json(res, 200, st.disk);
      if (req.method === "POST" && p.endsWith("/testall")) {
        if (st.healOnTest) st.health = [];
        return json(res, 200, []);
      }
      json(res, 404, { message: `no route ${req.method} ${p}` });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const cfgFor = (extra = {}) =>
  fakeConfig({
    radarr: { url: `${base}/radarr`, apiKey: "rk" },
    sonarr: { url: `${base}/sonarr`, apiKey: "sk" },
    plex: { url: `${base}/plex/x/x`, token: "pt", movieLibraries: [] },
    ...extra,
  });
const appsFor = () => arrApps(cfgFor());
const calls = (method, pathPart) => S.calls.filter((c) => c.method === method && c.path.includes(pathPart));

// ---- queue doctor ------------------------------------------------------------------------------

const qRec = (over) => ({
  id: 1,
  downloadId: "D1",
  title: "Some.Release-GRP",
  status: "downloading",
  trackedDownloadStatus: "ok",
  trackedDownloadState: "downloading",
  statusMessages: [],
  size: 100,
  sizeleft: 50,
  added: iso(Date.now() - 10 * HOUR),
  movieId: 7,
  movie: { id: 7, title: "Dune", year: 2021, tmdbId: 438631 },
  ...over,
});

test("diagnose: what's stuck and what isn't", () => {
  const [radarr] = appsFor();
  const now = Date.now();
  const dx = (over) => diagnose(groupQueue(radarr, [qRec(over)])[0], now, 6);
  assert.equal(dx({ estimatedCompletionTime: iso(now + HOUR) }).kind, "ok");
  assert.equal(dx({ status: "paused" }).kind, "ok");
  assert.equal(dx({ status: "queued", estimatedCompletionTime: undefined }).kind, "ok");
  assert.deepEqual([dx({ trackedDownloadState: "failedPending" }).kind, dx({ trackedDownloadState: "failedPending" }).search], ["drop", true]);
  const msg = (m) => ({
    trackedDownloadState: "importBlocked",
    trackedDownloadStatus: "warning",
    status: "completed",
    sizeleft: 0,
    statusMessages: [{ title: "x", messages: [m] }],
  });
  assert.equal(dx(msg("Found matching movie via grab history, but release was matched to movie by ID. Manual Import required.")).kind, "import");
  const notUp = dx(msg("Not an upgrade for existing movie file. Existing quality: Bluray-1080p."));
  assert.deepEqual([notUp.kind, notUp.search], ["drop", false]);
  assert.equal(dx(msg("No files found are eligible for import in /downloads/x")).kind, "drop");
  assert.equal(dx(msg("Caution: Found executable file with extension: '.exe'")).kind, "drop");
  assert.equal(dx(msg("Something nobody has seen before")).kind, "unknown");
  // Stalled torrent: old enough → act soon; brand new → wait the full stall time.
  const stalled = { trackedDownloadStatus: "warning", statusMessages: [{ title: "x", messages: ["The download is stalled with no connections"] }] };
  assert.equal(dx(stalled).graceMs, 20 * 60_000);
  assert.equal(dx({ ...stalled, added: iso(now - HOUR) }).graceMs, 6 * HOUR);
  // No ETA and no progress for longer than the stall time.
  assert.equal(dx({ added: iso(now - 7 * HOUR) }).kind, "drop");
  assert.equal(dx({ added: iso(now - 2 * HOUR) }).kind, "ok");
});

test("Sonarr season packs are one download, with all their episodes", () => {
  const [, sonarr] = appsFor();
  const recs = [1, 2, 3].map((n) => ({
    id: 100 + n,
    downloadId: "PACK",
    title: "Show.S01.1080p",
    episodeId: 500 + n,
    seriesId: 5,
    series: { id: 5, title: "Show", tvdbId: 77 },
    episode: { id: 500 + n, seasonNumber: 1, episodeNumber: n },
    status: "failed",
  }));
  const [g] = groupQueue(sonarr, recs);
  assert.deepEqual(g.ids, [101, 102, 103]);
  assert.deepEqual(g.episodeIds, [501, 502, 503]);
  assert.equal(g.label, "Show · Season 1 (3 episodes)");
});

test("queue doctor: failed → remove, blocklist, search; import-blocked by ID → import; not an upgrade → remove only; tells once what it can't fix", async () => {
  reset();
  let now = Date.now();
  const store = new Store(tmpDir());
  S.radarr.queue = [
    qRec({ id: 1, downloadId: "FAIL", trackedDownloadState: "failedPending", title: "Dune.Failed" }),
    qRec({
      id: 2,
      downloadId: "BYID",
      trackedDownloadState: "importBlocked",
      trackedDownloadStatus: "warning",
      status: "completed",
      sizeleft: 0,
      movieId: 8,
      movie: { id: 8, title: "Heat", year: 1995, tmdbId: 949 },
      statusMessages: [{ title: "x", messages: ["Release was matched to movie by ID. Manual Import required."] }],
    }),
    qRec({
      id: 3,
      downloadId: "NOTUP",
      trackedDownloadState: "importBlocked",
      trackedDownloadStatus: "warning",
      status: "completed",
      sizeleft: 0,
      movieId: 9,
      movie: { id: 9, title: "Alien", year: 1979, tmdbId: 348 },
      statusMessages: [{ title: "x", messages: ["Not an upgrade for existing movie file"] }],
    }),
    qRec({
      id: 4,
      downloadId: "ODD",
      trackedDownloadState: "importBlocked",
      trackedDownloadStatus: "warning",
      status: "completed",
      sizeleft: 0,
      movieId: 10,
      movie: { id: 10, title: "Odd", year: 2000, tmdbId: 1 },
      statusMessages: [{ title: "x", messages: ["A brand new problem"] }],
    }),
    qRec({ id: 5, downloadId: "FINE", estimatedCompletionTime: iso(now + HOUR) }),
  ];
  S.radarr.manual.BYID = [
    {
      path: "/dl/Heat.mkv",
      folderName: "Heat",
      movie: { id: 8 },
      quality: { quality: { name: "Bluray-1080p" } },
      languages: [{ id: 1 }],
      rejections: [],
      downloadId: "BYID",
    },
  ];
  const doctor = new QueueDoctor({ apps: appsFor(), store, stallHours: 6, maxTries: 3, now: () => now });

  // First sighting: nothing yet (Radarr gets a chance to handle failures itself).
  assert.equal(await doctor.run(), undefined);
  assert.equal(calls("DELETE", "/queue").length, 0);
  // Run by hand, it says what it's watching (only to whoever ran it).
  const watching = await doctor.run(true);
  assert.equal(watching.quiet, true);
  assert.match(watching.lines.join("\n"), /👀 \*\*Dune \(2021\)\*\* \(Radarr\): the download failed\. I'll step in in about 15 min/);

  now += 31 * 60_000;
  const r = await doctor.run();
  assert.equal(r.level, "warn");
  const text = r.lines.join("\n");
  assert.match(text, /Dune \(2021\).*the download failed.*blocklisted that release and searched for another copy/);
  assert.match(text, /Heat \(1995\).*manual import.*Imported it/);
  assert.match(text, /Alien \(1979\).*isn't better.*Removed the download \(the library copy stays\)/);
  assert.match(text, /Odd \(2000\).*needs a look/);
  assert.doesNotMatch(text, /FINE/);
  // Blocklisted on removal, without Radarr's own re-search (the doctor searches itself).
  const del = calls("DELETE", "/radarr/api/v3/queue/1")[0];
  assert.deepEqual(del.query, { removeFromClient: "true", blocklist: "true", skipRedownload: "true" });
  const cmds = calls("POST", "/command").map((c) => c.body);
  assert.deepEqual(
    cmds.find((c) => c.name === "MoviesSearch"),
    { name: "MoviesSearch", movieIds: [7] },
  );
  const imp = cmds.find((c) => c.name === "ManualImport");
  assert.equal(imp.files[0].movieId, 8);
  assert.equal(imp.files[0].path, "/dl/Heat.mkv");
  assert.ok(!cmds.some((c) => c.name === "MoviesSearch" && c.movieIds.includes(9)), "no search after a not-an-upgrade");
  // The request tracker's AI fixer will hold off on Dune for a while.
  assert.equal(claimedBy("movie:438631"), "queue doctor");

  // Next run: the odd one isn't repeated; nothing else to do.
  now += 11 * 60_000;
  assert.equal(await doctor.run(), undefined);
});

test("queue doctor: gives the AI helper one go at a problem it has no rule for, and gives up after AUTO_MAX_TRIES", async () => {
  reset();
  let now = Date.now();
  const store = new Store(tmpDir());
  const asked = [];
  const doctor = new QueueDoctor({
    apps: appsFor(),
    store,
    stallHours: 6,
    maxTries: 2,
    now: () => now,
    aiFix: () => async (q) => (asked.push(q), { fixed: true, summary: "removed it and grabbed another release." }),
  });
  S.radarr.queue = [
    qRec({
      id: 4,
      downloadId: "ODD",
      trackedDownloadState: "importBlocked",
      trackedDownloadStatus: "warning",
      status: "completed",
      sizeleft: 0,
      statusMessages: [{ title: "x", messages: ["A brand new problem"] }],
    }),
  ];
  await doctor.run();
  now += 31 * 60_000;
  const r = await doctor.run();
  assert.equal(asked.length, 1);
  assert.equal(asked[0].label, "Dune (2021)");
  assert.equal(asked[0].tmdbId, 438631);
  assert.match(r.lines[0], /🤖 \*\*Dune \(2021\)\*\*.*The AI helper took a look: removed it/);

  // The same title failing over and over: fixed twice, then it stops and asks.
  for (let n = 0; n < 3; n++) {
    S.radarr.queue = [qRec({ id: 10 + n, downloadId: `F${n}`, trackedDownloadState: "failed" })];
    await doctor.run();
    now += 16 * 60_000;
    const out = await doctor.run();
    if (n < 2) assert.match(out.lines.join(), /blocklisted/);
    else assert.match(out.lines.join(), /🛑 \*\*Dune \(2021\)\*\*.*fixed 2 times this week.*stopped/);
    now += 60_000;
  }
});

// ---- bad files ---------------------------------------------------------------------------------

test("bad files: camera copies, cut-off files, wrong audio and broken files are spotted; good ones pass", () => {
  const ok = {
    kind: "movie",
    size: 8e9,
    runtimeSec: 155 * 60,
    expectedMin: 156,
    audio: ["English"],
    original: "English",
    quality: "Bluray-1080p",
    release: "Dune.2021.1080p.BluRay",
    mediaInfo: true,
    hasVideo: true,
  };
  assert.deepEqual(inspect(ok, ["English"]), []);
  assert.match(inspect({ ...ok, quality: "CAM" }, [])[0], /camera copy/);
  assert.match(inspect({ ...ok, quality: "Unknown", release: "Dune.2021.HDCAM.x264-NOGRP" }, [])[0], /camera copy/);
  assert.deepEqual(inspect({ ...ok, release: "Dune.2021.1080p.WEB.mkv" }, []), [], "a .ts-like word in a normal name isn't a cam");
  assert.match(inspect({ ...ok, runtimeSec: 52 * 60 }, [])[0], /only 52 min long, but the movie runs 2 h 36 min/);
  assert.deepEqual(inspect({ ...ok, runtimeSec: 140 * 60 }, []), [], "a bit shorter is fine (credits, PAL speed-up)");
  assert.match(inspect({ ...ok, audio: ["German", "Russian"] }, ["English"])[0], /only has German \/ Russian audio \(the movie is in English\)/);
  assert.deepEqual(
    inspect({ ...ok, audio: ["English"], original: "Japanese" }, ["English"]),
    [],
    "an English dub of a Japanese film is fine when English is allowed",
  );
  assert.deepEqual(inspect({ ...ok, audio: [] }, ["English"]), [], "unknown audio isn't flagged");
  assert.match(inspect({ ...ok, size: 12 * 1024 ** 2 }, [])[0], /empty or broken \(12 MB/);
  assert.match(inspect({ ...ok, hasVideo: false, runtimeSec: 0 }, [])[0], /no video track/);
  // Episodes are allowed to vary more.
  assert.deepEqual(inspect({ ...ok, kind: "episode", size: 1e9, runtimeSec: 40 * 60, expectedMin: 60 }, []), []);
  assert.match(inspect({ ...ok, kind: "episode", size: 1e9, runtimeSec: 20 * 60, expectedMin: 60 }, [])[0], /episode runs 1 h/);

  assert.deepEqual(audioLanguages("eng/fre"), ["English", "French"]);
  assert.deepEqual(audioLanguages("English / Japanese"), ["English", "Japanese"]);
  assert.deepEqual(audioLanguages("eng/und"), []);
  assert.equal(runtimeSeconds("1:45:12"), 6312);
  assert.equal(runtimeSeconds("01:02:03.456"), 3723);
  assert.equal(runtimeSeconds("45:10"), 2710);
});

test("bad files: new imports are checked once, flagged for an OK, and replacing blocklists, deletes and searches", async () => {
  reset();
  const store = new Store(tmpDir());
  S.radarr.history = [
    { id: 90, eventType: "downloadFolderImported", movieId: 7, downloadId: "CAMDL", sourceTitle: "Dune.2021.HDCAM-X", date: iso(Date.now()) },
    { id: 91, eventType: "grabbed", movieId: 7, downloadId: "CAMDL", sourceTitle: "Dune.2021.HDCAM-X", date: iso(Date.now()) },
  ];
  S.radarr.movies["7"] = {
    id: 7,
    title: "Dune",
    year: 2021,
    runtime: 155,
    originalLanguage: { name: "English" },
    movieFile: {
      id: 70,
      size: 2e9,
      quality: { quality: { name: "CAM" } },
      sceneName: "Dune.2021.HDCAM-X",
      mediaInfo: { runTime: "2:35:00", audioLanguages: "eng", videoCodec: "x264" },
    },
  };
  S.radarr.histMovie = [{ id: 91, eventType: "grabbed", downloadId: "CAMDL", date: iso(Date.now()) }];
  S.sonarr.history = [
    {
      id: 92,
      eventType: "downloadFolderImported",
      seriesId: 5,
      episodeId: 501,
      downloadId: "EPDL",
      sourceTitle: "Show.S01E01",
      series: { id: 5, title: "Show" },
    },
  ];
  S.sonarr.episodes["501"] = { id: 501, seasonNumber: 1, episodeNumber: 1, episodeFileId: 51 };
  S.sonarr.files["51"] = {
    id: 51,
    size: 1.5e9,
    quality: { quality: { name: "WEBDL-1080p" } },
    sceneName: "Show.S01E01.1080p",
    mediaInfo: { runTime: "58:00", audioLanguages: "English", videoCodec: "h264" },
  };
  S.sonarr.series["5"] = { id: 5, runtime: 60, originalLanguage: { name: "English" } };

  const flagged = [];
  const check = new BadFileCheck({ apps: appsFor(), store, languages: ["English"], flag: async (f) => (flagged.push(f), "new") });
  const r = await check.run();
  assert.equal(flagged.length, 1);
  assert.equal(flagged[0].label, "Dune (2021)");
  assert.match(flagged[0].problems[0], /camera copy/);
  assert.equal(r.summary, "flagged 1 of 2 new files");
  // Checked files aren't looked at again.
  await check.run();
  assert.equal(flagged.length, 1);

  const msg = await replaceFile(appsFor()[0], flagged[0]);
  assert.match(msg, /Deleted the bad copy, blocklisted that release and searched for a better one/);
  assert.equal(calls("POST", "/radarr/api/v3/history/failed/91").length, 1);
  assert.equal(calls("DELETE", "/radarr/api/v3/moviefile/70").length, 1);
  assert.deepEqual(calls("POST", "/radarr/api/v3/command").at(-1).body, { name: "MoviesSearch", movieIds: [7] });
  // Already gone: nothing is deleted twice.
  assert.match(await replaceFile(appsFor()[0], flagged[0]), /already been replaced/);
});

// ---- missing search --------------------------------------------------------------------------

test("missing search: aired episodes and released movies, backs off, and says what turned up", async () => {
  reset();
  let now = Date.now();
  const store = new Store(tmpDir());
  S.sonarr.missing = [
    { id: 503, seriesId: 5, seasonNumber: 1, episodeNumber: 3, airDateUtc: iso(now - 30 * DAY), monitored: true, series: { title: "Show" } },
    { id: 504, seriesId: 5, seasonNumber: 1, episodeNumber: 4, airDateUtc: iso(now - 2 * HOUR), monitored: true, series: { title: "Show" } },
  ];
  S.radarr.movies = {
    2: { id: 2, title: "Alien", year: 1979, monitored: true, hasFile: false, isAvailable: true, added: iso(now - 10 * DAY) },
    3: { id: 3, title: "Future", year: 2030, monitored: true, hasFile: false, isAvailable: false },
    4: { id: 4, title: "Fresh", year: 2024, monitored: true, hasFile: false, isAvailable: true, added: iso(now - HOUR) },
  };
  const filler = new MissingFiller({ apps: appsFor().slice(0, 2), store, perRun: 10, now: () => now });
  const r1 = await filler.run();
  assert.match(r1.lines.join(), /Searched for 2 missing: Show \(1 episode\), 1 movie/);
  const cmds = S.calls.filter((c) => c.method === "POST" && c.path.endsWith("/command")).map((c) => c.body);
  assert.deepEqual(cmds, [
    { name: "MoviesSearch", movieIds: [2] },
    { name: "EpisodeSearch", episodeIds: [503] },
  ]);

  // Within the back-off: nothing new.
  now += 6 * HOUR;
  assert.equal(await filler.run(), undefined);
  assert.equal(backoff(1), DAY);
  assert.equal(backoff(3), 4 * DAY);
  assert.equal(backoff(9), 7 * DAY);

  // The episode turned up.
  S.sonarr.missing = S.sonarr.missing.filter((e) => e.id !== 503);
  now += DAY;
  const r2 = await filler.run();
  assert.match(r2.lines[0], /Turned up since the last search: \*\*Show · S01E03\*\*/);
  // A day on: the newer episode has now aired a day ago, and the newly added movie is due too.
  assert.match(r2.lines[1], /Searched for 3 missing: Show \(1 episode\), 2 movies/);
});

// ---- health watch ------------------------------------------------------------------------------

test("health watch: re-tests failing indexers first, gives them an hour, reports what's still wrong, and says when it clears", async () => {
  reset();
  let now = Date.now();
  const store = new Store(tmpDir());
  S.radarr.health = [{ source: "IndexerStatusCheck", type: "warning", message: "Indexers unavailable due to failures: NZBgeek" }];
  S.sonarr.disk = [{ path: "/tv", freeSpace: 30 * 1024 ** 3, totalSpace: 400 * 1024 ** 3 }];
  const watch = new HealthWatch({ apps: appsFor(), plex: cfgFor().plex, store, diskMinGb: 50, now: () => now });
  const step = async (mins = 5) => {
    now += mins * 60_000;
    return watch.run();
  };

  const r1 = await watch.run();
  assert.equal(calls("POST", "/radarr/api/v3/indexer/testall").length, 1, "self-heal first");
  assert.deepEqual(r1.lines, [], "nothing reported on the first sighting");
  const r2 = await step();
  assert.match(r2.lines.join("\n"), /Disk \/tv is nearly full: 30 GB free of 400 GB/, "disk: two checks in a row");
  assert.doesNotMatch(r2.lines.join("\n"), /Indexers/, "indexers get an hour");
  // The message changes as more indexers fail: still the same problem.
  S.radarr.health = [{ source: "IndexerStatusCheck", type: "warning", message: "Indexers unavailable due to failures: NZBgeek, DrunkenSlug" }];
  const r3 = await step(60);
  assert.match(r3.lines.join("\n"), /Radarr: Indexers unavailable due to failures: NZBgeek, DrunkenSlug \(I re-tested it, but it's still failing\)/);
  assert.equal((await step()).lines.length, 0, "said once");

  // Gone for one check isn't fixed; two is.
  S.radarr.health = [];
  S.sonarr.disk = [{ path: "/tv", freeSpace: 300 * 1024 ** 3, totalSpace: 400 * 1024 ** 3 }];
  assert.equal((await step()).lines.length, 0);
  const r4 = await step();
  assert.match(r4.lines.join("\n"), /🟢 Fixed.*Indexers unavailable/);
  assert.match(r4.lines.join("\n"), /🟢 Fixed: Disk \/tv/);

  // It comes back the same day: that's flapping. One note, then quiet (no more down / fixed lines).
  S.radarr.health = [{ source: "IndexerStatusCheck", type: "warning", message: "Indexers unavailable due to failures: NZBgeek" }];
  await step();
  const r5 = await step(65);
  assert.match(r5.lines.join("\n"), /🔁 Radarr: Indexers unavailable.*keeps coming and going \(2 times today\)/);
  S.radarr.health = [];
  await step();
  assert.equal((await step()).lines.length, 0, "its fix isn't news");
  S.radarr.health = [{ source: "IndexerStatusCheck", type: "warning", message: "Indexers unavailable due to failures: NZBgeek" }];
  await step();
  assert.equal((await step(65)).lines.length, 0, "no second note today");
  // …unless it stays down for hours.
  assert.match((await step(6 * 60)).lines.join(), /🟠 Radarr: Indexers unavailable.*\(down for 7 hours now\)/);

  // Plex remote access drops (it worked before).
  S.radarr.health = [];
  S.plex = { mappingState: "unknown", mappingError: "unreachable" };
  await step();
  assert.match((await step()).lines.join("\n"), /Plex remote access is down \(unreachable\)/);

  assert.equal(arrProblems(appsFor()[0], [{ source: "DownloadClientStatusCheck", type: "error", message: "x" }])[0].heal.what, "downloadClients");
  assert.equal(arrProblems(appsFor()[0], [{ source: "UpdateCheck", type: "notice", message: "x" }]).length, 0);
  assert.equal(diskProblems([{ path: "/a", freeSpace: 1e9, totalSpace: 1e12 }], 0)[0].level, "error", "under 2%");
});

// ---- runner ----------------------------------------------------------------------------------

test("runner: switches are remembered, runs record a summary, reports only when there's something to say", async () => {
  const store = new Store(tmpDir());
  const reports = [];
  let say = { level: "ok", title: "Did a thing", lines: ["🔧 fixed X"], summary: "1 fixed" };
  const jobs = [
    { key: "queue", name: "Queue doctor", blurb: "", everyMs: 60_000, defaultOn: true, run: async () => say },
    { key: "health", name: "Health watch", blurb: "", everyMs: 60_000, defaultOn: true, missing: "needs Radarr", run: async () => say },
  ];
  const runner = new AutoRunner(jobs, store, async (j, r) => reports.push([j.key, r.title]));
  assert.equal(runner.isOn("queue"), true);
  assert.equal(runner.isOn("health"), false, "can't run without its service");
  runner.setOn("queue", false);
  assert.equal(new AutoRunner(jobs, store, async () => {}).isOn("queue"), false, "remembered");
  await runner.run("queue", true);
  assert.deepEqual(reports, [["queue", "Did a thing"]]);
  say = { level: "info", title: "x", lines: [], summary: "nothing to do" };
  await runner.run("queue", true);
  assert.equal(reports.length, 1);
  assert.equal(runner.status().find((s) => s.key === "queue").summary, "nothing to do");
  claim("tv:1", "ai fixer", 1000);
  assert.equal(claimedBy("tv:1"), "ai fixer");
});

// ---- approvals: Discord buttons, website, signed links --------------------------------------

function moduleEnv(extra = {}) {
  const cfg = cfgFor({ publicUrl: "https://bot.example", ...extra });
  const store = new Store(cfg.dataDir);
  const client = fakeClient();
  client.token = "x";
  const subs = [];
  const ctx = {
    cfg,
    store,
    client,
    services: {},
    notifier: { subscribe: (fn) => subs.push(fn) },
    access: { isAdmin: (i) => i.admin === true },
    hooks: {},
    bus: { on() {}, emit() {} },
  };
  const mod = automations(ctx);
  return { cfg, store, client, mod, subs, hooks: ctx.hooks };
}

function routesOf(mod) {
  const routes = {};
  mod.routes({ get: (p, fn) => (routes[`GET ${p}`] = fn), post: (p, fn) => (routes[`POST ${p}`] = fn) });
  return routes;
}
function fakeRes() {
  const r = { code: 200, body: "", headers: {} };
  r.status = (c) => ((r.code = c), r);
  r.type = (t) => ((r.headers.type = t), r);
  r.set = (k, v) => ((r.headers[k] = v), r);
  r.send = (b) => ((r.body = b), r);
  return r;
}

test("approvals: a flagged file is posted with Replace / Keep, pushed with signed links, and can be decided once from anywhere", async () => {
  reset();
  const pushed = [];
  const mails = [];
  const env = moduleEnv();
  const outbox = new Outbox({
    cfg: {
      ...env.cfg,
      ntfy: { url: `${base}/ntfy/x/x/x`, topic: "admin-topic", token: "tk" },
      email: { host: "h", port: 587, secure: false, from: "bot@x", adminTo: ["boss@x.com"] },
    },
    store: env.store,
    mailer: { sendMail: async (m) => mails.push(m) },
  });
  setOutbox(outbox);
  S.radarr.movies["7"] = { id: 7, title: "Dune", year: 2021, movieFile: { id: 70 } };
  const file = {
    app: "radarr",
    label: "Dune (2021)",
    problems: ["it's a camera copy (CAM / telesync) recorded in a cinema"],
    fileId: 70,
    movieId: 7,
    downloadId: "CAMDL",
    release: "Dune.2021.HDCAM-X",
    size: 2e9,
  };
  assert.equal(await env.mod.flag(file), "new");
  assert.equal(await env.mod.flag(file), "known", "asked once per file");

  // Discord: posted in the admin channel with buttons.
  const post = env.client.sent.find((s) => s.channelId === "c-admin");
  const comps = post.payload.components[0].toJSON().components;
  assert.deepEqual(
    comps.map((c) => c.custom_id),
    [`auto:yes:${env.mod.approvals.pending()[0].id}`, `auto:no:${env.mod.approvals.pending()[0].id}`],
  );
  // Push: high priority, with buttons that act directly.
  await new Promise((r) => setTimeout(r, 100));
  const push = S.ntfy.at(-1);
  assert.equal(push.topic, "admin-topic");
  assert.equal(push.priority, 4);
  assert.equal(push.auth, "Bearer tk");
  assert.equal(push.actions[0].action, "http");
  assert.match(push.actions[0].url, /^https:\/\/bot\.example\/auto\/approve\/\w+\?act=yes&exp=\d+&sig=/);
  // Email: straight away (it needs an answer), with the same links.
  assert.equal(mails.length, 1);
  assert.match(mails[0].subject, /✋ Replace a bad file\? Dune \(2021\)/);
  assert.match(mails[0].html, /auto\/approve\//);

  // A mail scanner opening the link changes nothing; the button on that page does.
  const id = env.mod.approvals.pending()[0].id;
  const routes = routesOf(env.mod);
  const url = new URL(push.actions[0].url);
  const reqOf = (method, q = Object.fromEntries(url.searchParams)) => ({ method, params: { id }, query: q, headers: { accept: "text/html" } });
  const getRes = fakeRes();
  await routes["GET /auto/approve/:id"](reqOf("GET"), getRes);
  assert.match(getRes.body, /<form method="post">/);
  assert.equal(env.mod.approvals.get(id).state, "pending");
  const forged = fakeRes();
  await routes["POST /auto/approve/:id"](reqOf("POST", { ...Object.fromEntries(url.searchParams), sig: "x".repeat(32) }), forged);
  assert.equal(forged.code, 403);
  const postRes = fakeRes();
  await routes["POST /auto/approve/:id"](reqOf("POST"), postRes);
  assert.match(postRes.body, /Deleted the bad copy/);
  assert.equal(env.mod.approvals.get(id).state, "done");
  assert.equal(calls("DELETE", "/radarr/api/v3/moviefile/70").length, 1);
  // The Discord post was updated: no buttons left.
  const msg = env.client.messages.get(env.mod.approvals.get(id).post.messageId);
  assert.equal(msg.edits.at(-1).components.length, 0);
  // Deciding again does nothing.
  assert.match(await env.mod.decide(id, true, "someone"), /already been decided/);
  assert.equal(calls("DELETE", "/radarr/api/v3/moviefile/70").length, 1);
  setOutbox(undefined);
});

test("approvals: Discord / website buttons are admin-only; Keep it leaves the file", async () => {
  reset();
  const env = moduleEnv({ publicUrl: undefined });
  await env.mod.flag({ app: "radarr", label: "Heat (1995)", problems: ["broken"], fileId: 10, movieId: 1, size: 1 });
  const id = env.mod.approvals.pending()[0].id;
  const replies = [];
  const button = (customId, admin) => ({
    customId,
    admin,
    user: { id: "u1", username: "boss", displayName: "Boss" },
    reply: async (p) => replies.push(p),
    deferUpdate: async () => {},
    editReply: async (p) => replies.push(p),
    followUp: async (p) => replies.push(p),
  });
  await env.mod.components.auto(button(`auto:yes:${id}`, false));
  assert.match(replies[0].content, /Only admins/);
  assert.equal(env.mod.approvals.get(id).state, "pending");
  await env.mod.components.auto(button(`auto:no:${id}:l`, true));
  assert.equal(env.mod.approvals.get(id).state, "declined");
  assert.match(replies.at(-1).content, /👍 Kept \*\*Heat \(1995\)\*\*/);
  assert.equal(calls("DELETE", "/moviefile/").length, 0);
});

// ---- outbox ---------------------------------------------------------------------------------

test("outbox: admin alerts are batched into one email, pushes go out from the push level up, duplicates are dropped", async () => {
  reset();
  const mails = [];
  const store = new Store(tmpDir());
  const o = new Outbox({
    cfg: {
      email: { host: "h", port: 587, secure: false, from: "bot@x", adminTo: ["a@x.com", "b@x.com"] },
      ntfy: { url: `${base}/ntfy/x/x/x`, topic: "adm" },
      alerts: { emailLevel: "info", pushLevel: "warn", digestMinutes: 5 },
    },
    store,
    mailer: { sendMail: async (m) => mails.push(m) },
    serverName: () => "Nogref's Plex",
  });
  o.admin({ level: "info", title: "Searched for 3 missing", text: "🔎 **Show** (3 episodes)" });
  o.admin({ level: "error", title: "Radarr is down", key: "k1" });
  o.admin({ level: "error", title: "Radarr is down", key: "k1" });
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(
    S.ntfy.filter((n) => n.topic === "adm").map((n) => n.title),
    ["Radarr is down"],
    "info isn't pushed; the duplicate is dropped",
  );
  assert.equal(mails.length, 0, "email waits for the digest");
  await o.flushDigest();
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, "a@x.com, b@x.com");
  assert.match(mails[0].subject, /Nogref's Plex: 2 updates/);
  assert.match(mails[0].html, /<b>Show<\/b>/);
  assert.match(mails[0].text, /Radarr is down/);
  o.stop();
});

test("outbox: personal updates follow /notify, fall back when Discord can't reach someone, and never carry secrets", async () => {
  reset();
  const mails = [];
  const store = new Store(tmpDir());
  const o = new Outbox({
    cfg: {
      email: { host: "h", port: 587, secure: false, from: "bot@x", adminTo: [] },
      ntfy: { url: `${base}/ntfy/x/x/x` },
      alerts: { emailLevel: "info", pushLevel: "warn", digestMinutes: 5 },
    },
    store,
    mailer: { sendMail: async (m) => mails.push(m) },
  });
  o.setContacts((id) => (id === "web:abc" ? { name: "Alice", email: "alice@x.com" } : id === "42" ? { name: "Bob" } : undefined));
  setPersonalRelay({ plan: (id) => o.plan(id), send: (id, p, fb) => o.person(id, noteFromPayload(p), fb) });
  const client = fakeClient();

  // Website people: email from their account.
  assert.equal(await dm(client, "web:abc", "✅ **Dune** is on Plex now. Enjoy!"), true);
  assert.equal(mails.at(-1).to, "alice@x.com");
  assert.equal(mails.at(-1).subject, "✅ Dune is on Plex now. Enjoy!");
  // Discord member with DMs open: Discord only (the default).
  assert.equal(await dm(client, "42", "hello"), true);
  assert.equal(client.dms.length, 1);
  // DMs closed and nothing set up: nothing reached them.
  client.closedDMs.add("42");
  assert.equal(await dm(client, "42", "update 1"), false);
  // They add a push topic: closed DMs fall back to push.
  o.setPrefs("42", { push: "bob-topic" });
  assert.equal(await dm(client, "42", "update 2"), true);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(S.ntfy.at(-1).topic, "bob-topic");
  assert.equal(S.ntfy.at(-1).message, "update 2");
  // "Everywhere": Discord and push and email.
  client.closedDMs.delete("42");
  o.setPrefs("42", { via: "all", email: "bob@x.com" });
  const before = mails.length;
  assert.equal(await dm(client, "42", { embeds: [{ title: "⚠️ Stuck download", description: "**Heat** stalled <t:1700000000:R>" }] }), true);
  assert.equal(client.dms.length, 2);
  assert.equal(mails.length, before + 1);
  assert.equal(mails.at(-1).subject, "⚠️ Stuck download");
  assert.match(mails.at(-1).text, /Heat stalled|\*\*Heat\*\* stalled \d+ days? ago/);
  // Passwords stay on Discord.
  const n = mails.length;
  await dm(client, "42", { content: "Your login", embeds: [{ description: "password: hunter2" }] }, { discordOnly: true });
  assert.equal(mails.length, n);
  setPersonalRelay(undefined);
  o.stop();
});

test("outbox: Discord markup becomes readable text and simple HTML", () => {
  assert.equal(discordText("<@123> asked in <#9> <@&5>\n-# small print"), "someone asked in the Discord channel\nsmall print");
  assert.match(discordText("<t:1700000000:R>"), /ago$/);
  const note = noteFromPayload({
    content: "Hi",
    embeds: [{ data: { title: "T", description: "D", fields: [{ name: "F", value: "V" }] } }],
    components: [{ components: [{ url: "https://x.example", label: "Open" }] }],
  });
  assert.deepEqual(note, { title: undefined, text: "Hi\n\n**T**\n\nD\n\n**F:** V", link: "https://x.example" });
  assert.equal(mdHtml("**a** <script> [x](https://y.example)"), '<b>a</b> &lt;script&gt; <a href="https://y.example">x</a>');
});

test("/notify: choose email or push, get a private topic, and a test", async () => {
  reset();
  const mails = [];
  const store = new Store(tmpDir());
  const cfg = fakeConfig({ email: { host: "h", port: 587, secure: false, from: "bot@x", adminTo: [] }, ntfy: { url: `${base}/ntfy/x/x/x` } });
  const o = new Outbox({ cfg, store, mailer: { sendMail: async (m) => mails.push(m) } });
  setOutbox(o);
  const mod = notifySettings({ cfg, store, client: fakeClient() });
  const run = async (opts, userId = "42") => {
    let out;
    const i = {
      user: { id: userId },
      deferReply: async () => {},
      editReply: async (p) => (out = p),
      options: { getString: (k) => opts[k] ?? null, getBoolean: (k) => opts[k] ?? null },
    };
    await mod.commands[0].execute(i);
    return out;
  };
  let out = await run({ email: "not an email" });
  assert.match(out.content, /doesn't look like an email/);
  out = await run({ send_to: "push" });
  assert.match(out.content, /Updates now go to: Phone push.*\n.*private push topic/s);
  const topic = o.prefs("42").push;
  assert.match(topic, /^mh-[A-Za-z0-9]{12}$/);
  assert.match(out.embeds[0].data.description, new RegExp(`subscribe to \`${topic}\``));
  out = await run({ email: "bob@x.com", send_to: "all", test: true });
  await new Promise((r) => setTimeout(r, 50));
  assert.match(out.content, /Sent a test by phone push and email \(bob@x\.com\)/);
  assert.equal(S.ntfy.at(-1).topic, topic);
  // Website people can't pick Discord.
  out = await run({ send_to: "discord" }, "web:abc");
  assert.match(out.content, /don't have Discord DMs here/);
  setOutbox(undefined);
  o.stop();
});

// ---- the AI helper where the rules run out ---------------------------------------------------

test("queue doctor: a title that keeps failing gets one AI pick of a different copy before the admins are asked", async () => {
  reset();
  let now = Date.now();
  const store = new Store(tmpDir());
  const jobs = [];
  let answer = { fixed: true, summary: "grabbed the usenet copy from another group." };
  const doctor = new QueueDoctor({ apps: appsFor(), store, stallHours: 6, maxTries: 2, now: () => now, aiTask: () => async (j) => (jobs.push(j), answer) });
  const failOnce = async (n) => {
    S.radarr.queue = [qRec({ id: 20 + n, downloadId: `F${n}`, title: `Dune.2021.BAD-${n}`, trackedDownloadState: "failed" })];
    await doctor.run();
    now += 16 * 60_000;
    const out = await doctor.run();
    now += 60_000;
    return out;
  };
  await failOnce(0);
  await failOnce(1);
  const r = await failOnce(2);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].by, "the queue doctor");
  assert.match(
    jobs[0].text,
    /removed a failed or stalled download for it 2 times[\s\S]*"Dune\.2021\.BAD-0", "Dune\.2021\.BAD-1", "Dune\.2021\.BAD-2"[\s\S]*Its ref: movie\/438631[\s\S]*list_releases/,
  );
  assert.ok(calls("DELETE", "/radarr/api/v3/queue/22").length, "the failing download was removed first");
  assert.match(r.lines.join(), /🤖 \*\*Dune \(2021\)\*\*.*picked a different copy: grabbed the usenet copy/);
  // It counts as a fresh start; if it keeps failing after that, the admins hear (no second AI pick this week).
  answer = { fixed: false, summary: "nothing else out there." };
  await failOnce(3);
  await failOnce(4);
  const last = await failOnce(5);
  assert.equal(jobs.length, 1);
  assert.match(last.lines.join(), /🛑 \*\*Dune \(2021\)\*\*.*fixed 2 times this week.*stopped/);
});

test("missing search: after 4 empty searches the AI looks for a setup problem, once a month per show", async () => {
  reset();
  let now = Date.now();
  const store = new Store(tmpDir());
  const jobs = [];
  S.sonarr.missing = [101, 102].map((id) => ({
    id,
    seriesId: 9,
    seasonNumber: 1,
    episodeNumber: id - 100,
    airDateUtc: iso(now - 90 * DAY),
    monitored: true,
    series: { title: "Anime Show", tmdbId: 777 },
  }));
  const filler = new MissingFiller({
    apps: appsFor().slice(0, 2),
    store,
    perRun: 10,
    now: () => now,
    aiTask: () => async (j) => (
      jobs.push(j),
      { fixed: true, summary: "its series type was Standard but releases use absolute numbering; set it to Anime and searched." }
    ),
  });
  let r;
  for (let n = 0; n < 4; n++) {
    r = await filler.run();
    now += 8 * DAY;
  }
  assert.equal(jobs.length, 1, "one look for the whole show");
  assert.match(jobs[0].text, /searching for \*\*Anime Show \(e\.g\. Anime Show · S01E01\)\*\* 4 times over 24 days[\s\S]*Its ref: show\/777[\s\S]*series type/);
  assert.match(r.lines.join("\n"), /🤖 \*\*Anime Show\*\* never turned up, so the AI helper looked: its series type/);
  await filler.run();
  assert.equal(jobs.length, 1, "not again within a month");
});

test("bad files: the AI gives a second opinion (and can clear a flag); the AI's flag_bad_file asks the admins directly", async () => {
  reset();
  const env = moduleEnv({ publicUrl: undefined });
  const jobs = [];
  let verdict = "VERDICT: fine - it's the theatrical cut, which really is 52 minutes shorter.";
  env.mod.flag; // the hook is set when the module is made
  const ctxHooks = env.hooks;
  ctxHooks.aiTask = async (j) => (jobs.push(j), { fixed: false, summary: "", text: `Checked it.\n${verdict}` });
  const file = {
    app: "radarr",
    label: "Dune (2021)",
    problems: ["it's only 104 min long, but the movie runs 2 h 36 min (cut off, or a sample?)"],
    fileId: 70,
    movieId: 7,
    ref: "movie/438631",
    release: "Dune.2021.Theatrical",
    size: 8e9,
  };
  assert.equal(await env.mod.flag(file), "cleared");
  assert.equal(env.mod.approvals.pending().length, 0);
  assert.match(jobs[0].text, /flagged the copy of \*\*Dune \(2021\)\*\*[\s\S]*Its ref: movie\/438631[\s\S]*VERDICT/);
  assert.ok(env.client.sent.some((m) => /AI helper had a look and says it's fine: it's the theatrical cut/.test(m.payload.content ?? "")));
  verdict = "VERDICT: bad - the audio track is German only.";
  assert.equal(await env.mod.flag({ ...file, fileId: 71 }), "new");
  assert.match(env.mod.approvals.pending()[0].file.problems.at(-1), /the AI helper agrees: the audio track is German only/);

  // flag_bad_file (the AI, e.g. from a /report): no second opinion, straight to the admins.
  S.radarr.movies["7"] = { id: 7, title: "Heat", year: 1995, tmdbId: 949, movieFile: { id: 90, size: 5e9, sceneName: "Heat.1995.GERMAN" } };
  S.radarr.histMovie = [{ id: 5, eventType: "downloadFolderImported", downloadId: "HDL", date: iso(Date.now()) }];
  const before = jobs.length;
  const said = await ctxHooks.flagBadFile({ ref: "movie/949", reason: "only has German audio" });
  assert.match(said, /Asked the admins to OK replacing Heat \(1995\)/);
  assert.equal(jobs.length, before);
  const a = env.mod.approvals.pending().find((x) => x.file.fileId === 90);
  assert.deepEqual([a.file.downloadId, a.file.problems], ["HDL", ["only has German audio"]]);
  assert.match(await ctxHooks.flagBadFile({ ref: "movie/949", reason: "again" }), /already waiting/);

  assert.deepEqual(parseVerdict("blah\n**VERDICT: fine** — ok"), { fine: true, why: "ok" });
  assert.equal(parseVerdict("no verdict here"), undefined);
});

test("Cleanuparr: a removal is traced to its title for the trackers; a title that keeps failing gets one AI pick, then the admins", async () => {
  reset();
  let now = Date.now();
  const store = new Store(tmpDir());
  const jobs = [];
  const replacing = [];
  let answer = { fixed: true, summary: "grabbed a well-seeded copy from another group." };
  const watch = new CleanuparrWatch({
    apps: appsFor(),
    store,
    maxTries: 2,
    now: () => now,
    aiTask: () => async (j) => (jobs.push(j), answer),
    onReplacing: (match, label) => replacing.push({ match, label }),
  });
  // Radarr keeps hashes in upper case; Cleanuparr sends lower case.
  const movieHist = (n) => [
    { movieId: 7, downloadId: `HASH${n}`, sourceTitle: `Dune.2021.BAD-${n}`, movie: { id: 7, title: "Dune", year: 2021, tmdbId: 438631 } },
  ];
  const removed = (n, reason = "Stalled") =>
    cleanuparrEvent({
      title: `Deleting item from queue with reason: ${reason}`,
      message: `Dune.2021.BAD-${n}\n\n**Reason:** ${reason}\n\n**Removed from client?:** True\n\n**Hash:** hash${n}\n\n**Instance type:** Radarr\n\n**Url:** http://radarr/`,
    });
  for (let n = 0; n < 6; n++) S.radarr.byDownload[`HASH${n}`] = movieHist(n);

  // A strike: nothing counted, nobody told.
  const strike = cleanuparrEvent({
    title: "Strike received with reason: Stalled",
    message: "Dune.2021.BAD-0\n\n**Strike count:** 1\n\n**Hash:** hash0\n\n**Instance type:** Radarr",
  });
  assert.equal(await watch.handle(strike), undefined);
  assert.equal(replacing.length, 0);
  assert.ok(watch.lastEventAt(), "it remembers Cleanuparr is talking to it");

  // First removal: the trackers hear, no report (Cleanuparr's own alert covers it).
  assert.equal(await watch.handle(removed(0)), undefined);
  assert.deepEqual(replacing[0], { match: { kind: "movie", tmdbId: 438631 }, label: "Dune (2021)" });
  assert.equal(calls("GET", "/radarr/api/v3/history").at(-1).query.downloadId, "HASH0");
  assert.equal(calls("DELETE", "/queue").length, 0, "it never removes anything itself");

  // Second within the week: AUTO_MAX_TRIES reached, the AI picks a different copy once.
  now += HOUR;
  const r = await watch.handle(removed(1, "FailedImport"));
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].by, "Cleanuparr");
  assert.match(
    jobs[0].text,
    /Cleanuparr has removed a failed or stalled download for it 2 times[\s\S]*"Dune\.2021\.BAD-0", "Dune\.2021\.BAD-1"[\s\S]*movie\/438631/,
  );
  assert.match(r.lines.join(), /🤖 \*\*Dune \(2021\)\*\*.*picked a different one: grabbed a well-seeded copy/);

  // Keeps failing after that: no second AI pick this week; the admins are asked once.
  answer = { fixed: false, summary: "nothing else out there." };
  now += HOUR;
  assert.equal(await watch.handle(removed(2)), undefined);
  now += HOUR;
  const last = await watch.handle(removed(3));
  assert.equal(jobs.length, 1);
  assert.match(last.lines.join(), /🛑 \*\*Dune \(2021\)\*\*.*Cleanuparr removed 2 bad copies this week.*needs a look/);
  now += HOUR;
  assert.equal(await watch.handle(removed(4)), undefined, "told once");

  // A hash the arrs don't know: nothing happens.
  const unknown = cleanuparrEvent({ title: "Deleting item from queue with reason: Stalled", message: "X\n\n**Hash:** zz\n\n**Instance type:** Sonarr" });
  assert.equal(await watch.handle(unknown), undefined);
  store.close();
});

test("Cleanuparr: episodes are traced through Sonarr's history", async () => {
  reset();
  const store = new Store(tmpDir());
  const replacing = [];
  const watch = new CleanuparrWatch({ apps: appsFor(), store, maxTries: 3, onReplacing: (match, label) => replacing.push({ match, label }) });
  const series = { id: 3, title: "Severance", tvdbId: 371980, tmdbId: 95396 };
  S.sonarr.byDownload.PACK = [1, 2].map((e) => ({
    seriesId: 3,
    episodeId: 30 + e,
    downloadId: "PACK",
    series,
    episode: { id: 30 + e, seasonNumber: 2, episodeNumber: e },
  }));
  const t = await watch.target({ hash: "pack", app: "sonarr" });
  assert.deepEqual(t.episodeIds, [31, 32]);
  assert.equal(t.label, "Severance · Season 2 (2 episodes)");
  await watch.handle(
    cleanuparrEvent({ title: "Deleting item from queue with reason: Stalled", message: "Sev.S02\n\n**Hash:** pack\n\n**Instance type:** Sonarr" }),
  );
  assert.deepEqual(replacing[0].match, { kind: "tv", tvdbId: 371980, tmdbId: 95396 });
  store.close();
});
