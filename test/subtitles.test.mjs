// /subtitles through Bazarr: missing → download, wrong → blacklist (or delete + download), out of
// sync → re-time; the card's buttons; plain titles; episodes; the cooldown. Bazarr is a small fake
// that follows Bazarr's own API (routes and parameters as in its source).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { startArrMock } from "./mockArr.mjs";
import { fakeConfig, fakeInteraction, json } from "./helpers.mjs";
import { setDefaultTimeout } from "../dist/core/http.js";
import { buildServices } from "../dist/services/index.js";
import { subtitles } from "../dist/modules/subtitles.js";

let arr;
let baz;
const B = { calls: [], movies: {}, episodes: {}, history: {}, found: true };
function startBazarr() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const q = Object.fromEntries(url.searchParams);
    const p = url.pathname.replace(/^\/api\//, "");
    const send = (code, data) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(data === undefined ? "" : JSON.stringify(data));
    };
    if (req.headers["x-api-key"] !== "bk") return send(401, { message: "Unauthorized" });
    B.calls.push({ method: req.method, path: p, query: q });
    const movie = () => B.movies[q["radarrid[]"] ?? q.radarrid];
    const ep = () => B.episodes[q["episodeid[]"] ?? q.episodeid];
    const add = (item, lang, key) => {
      const path = `/media/${item.title}.${lang}.srt`;
      item.subtitles = [
        ...item.subtitles.filter((s) => s.code2 !== lang),
        { name: lang === "es" ? "Spanish" : "English", code2: lang, path, forced: false, hi: false },
      ];
      item.missing_subtitles = item.missing_subtitles.filter((s) => s.code2 !== lang);
      (B.history[key] ??= []).unshift({
        action: 1,
        provider: "opensubtitles",
        subs_id: `sub-${B.calls.length}`,
        subtitles_path: path,
        language: { code2: lang },
      });
    };
    if (p === "system/status") return send(200, { data: { bazarr_version: "1.5" } });
    if (p === "system/languages")
      return send(200, [
        { name: "English", code2: "en", enabled: true },
        { name: "Spanish", code2: "es", enabled: true },
        { name: "French", code2: "fr", enabled: false },
      ]);
    if (p === "movies" && req.method === "GET") return send(200, { data: movie() ? [movie()] : [], total: 1 });
    if (p === "episodes" && req.method === "GET") return send(200, { data: ep() ? [ep()] : [], total: 1 });
    if (p === "movies/subtitles" && req.method === "PATCH") {
      if (B.found) add(movie(), q.language, `m${q.radarrid}`);
      return send(204);
    }
    if (p === "episodes/subtitles" && req.method === "PATCH") {
      if (B.found) add(ep(), q.language, `e${q.episodeid}`);
      return send(204);
    }
    if (p === "movies/subtitles" && req.method === "DELETE") {
      movie().subtitles = movie().subtitles.filter((s) => s.path !== q.path);
      return send(204);
    }
    if (p === "movies/history") return send(200, { data: B.history[`m${q.radarrid}`] ?? [] });
    if (p === "episodes/history") return send(200, { data: B.history[`e${q.episodeid}`] ?? [] });
    if (p === "movies/blacklist" && req.method === "POST") {
      movie().subtitles = movie().subtitles.filter((s) => s.path !== q.subtitles_path);
      if (B.found) add(movie(), q.language, `m${q.radarrid}`);
      return send(200);
    }
    if (p === "subtitles" && req.method === "PATCH") return send(204);
    send(404, { message: `no route ${req.method} ${p}` });
  });
  return new Promise((r) =>
    server.listen(0, "127.0.0.1", () => r({ base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((c) => server.close(c)) })),
  );
}

before(async () => {
  arr = await startArrMock();
  baz = await startBazarr();
  setDefaultTimeout(3000);
});
after(async () => {
  await arr.close();
  await baz.close();
});
beforeEach(() => {
  arr.reset();
  Object.assign(B, {
    calls: [],
    found: true,
    history: {},
    movies: {
      1: {
        radarrId: 1,
        title: "Heat",
        subtitles: [{ name: "English", code2: "en", path: null, embedded_track_id: 3 }],
        missing_subtitles: [{ name: "Spanish", code2: "es" }],
      },
    },
    episodes: {
      502: {
        sonarrSeriesId: 5,
        sonarrEpisodeId: 502,
        title: "Two",
        season: 1,
        episode: 2,
        subtitles: [],
        missing_subtitles: [{ name: "English", code2: "en" }],
      },
    },
  });
});

function setup() {
  const cfg = fakeConfig({
    radarr: { url: `${arr.base}/radarr`, apiKey: "rk" },
    sonarr: { url: `${arr.base}/sonarr`, apiKey: "rk" },
    bazarr: { url: baz.base, apiKey: "bk", language: "en" },
  });
  const mod = subtitles({ cfg, services: buildServices(cfg) });
  const cmd = mod.commands[0];
  const ask = async (options, userId = "u1") => {
    const i = fakeInteraction({ options, userId });
    await cmd.execute(i);
    return i;
  };
  const tap = async (customId, userId = "u1") => {
    const i = fakeInteraction({ customId, userId });
    await mod.components.subs(i);
    return i;
  };
  return { mod, cmd, ask, tap };
}
const desc = (i) => json(i.last().embeds[0]).description;

test("missing: downloads the language, then says how to turn it on; the card offers the other fixes", async () => {
  const env = setup();
  const i = await env.ask({ title: "m:1", problem: "missing", language: "Spanish" });
  assert.match(desc(i), /^✅ Found Spanish subtitles\. In the player, turn subtitles on and pick Spanish/);
  assert.match(desc(i), /\*\*On file:\*\* English · inside the video, Spanish/);
  assert.equal(json(i.last().embeds[0]).title, "💬 Subtitles · Heat (1995)");
  assert.deepEqual(B.calls.find((c) => c.method === "PATCH").query, { radarrid: "1", language: "es", forced: "False", hi: "False" });
  const ids = i.last().components.flatMap((r) => json(r).components.map((c) => c.custom_id));
  assert.deepEqual(ids, ["subs:missing:es:m1", "subs:wrong:es:m1", "subs:sync:es:m1"]);
  // Already there (English is inside the video): says so instead of searching.
  const again = await env.ask({ title: "m:1", problem: "missing" });
  assert.match(desc(again), /^There are already English subtitles inside the video file/);
  // Nothing found.
  B.found = false;
  B.movies[1].missing_subtitles.push({ name: "French", code2: "fr" });
  assert.match(desc(await env.ask({ title: "m:1", problem: "missing", language: "fr" })), /^😕 No French subtitles turned up/);
});

test("wrong: Bazarr's own blacklist when it downloaded them, else delete and download; built-in ones get a separate set", async () => {
  const env = setup();
  assert.match(desc(await env.ask({ title: "m:1", problem: "wrong" })), /^✅ Got a separate set of English subtitles/, "English was only inside the video");
  const bl = await env.ask({ title: "m:1", problem: "wrong" }, "u2");
  assert.match(desc(bl), /^✅ Threw those English subtitles away \(they won't be used again\) and got a different set/);
  const post = B.calls.find((c) => c.path === "movies/blacklist");
  assert.deepEqual(post.query, { radarrid: "1", provider: "opensubtitles", subs_id: post.query.subs_id, language: "en", subtitles_path: "/media/Heat.en.srt" });
  // Added by hand (no history): delete the file, then download.
  B.history = {};
  await env.ask({ title: "m:1", problem: "wrong" }, "u3");
  assert.ok(B.calls.some((c) => c.method === "DELETE" && c.path === "movies/subtitles" && c.query.path === "/media/Heat.en.srt"));
});

test("out of sync: re-times the file; built-in subtitles can't be", async () => {
  const env = setup();
  assert.match(desc(await env.ask({ title: "m:1", problem: "sync" })), /inside the video file, so they can't be re-timed/);
  await env.ask({ title: "m:1", problem: "missing", language: "es" });
  const i = await env.ask({ title: "m:1", problem: "sync", language: "es" });
  assert.match(desc(i), /^🔧 Re-timing the Spanish subtitles/);
  assert.deepEqual(B.calls.find((c) => c.path === "subtitles").query, {
    action: "sync",
    language: "es",
    path: "/media/Heat.es.srt",
    type: "movie",
    id: "1",
    forced: "False",
    hi: "False",
  });
});

test("episodes, plain titles, buttons, the cooldown and clear errors", async () => {
  const env = setup();
  assert.match((await env.ask({ title: "s:5", problem: "missing" })).last().content, /Which episode of \*\*The Show\*\*\? Give the season and episode too/);
  const ep = await env.ask({ title: "The Show", problem: "missing", season: 1, episode: 2 });
  assert.equal(json(ep.last().embeds[0]).title, "💬 Subtitles · The Show S01E02");
  assert.match(desc(ep), /^✅ Found English subtitles/);
  assert.deepEqual(B.calls.find((c) => c.path === "episodes/subtitles").query, {
    seriesid: "5",
    episodeid: "502",
    language: "en",
    forced: "False",
    hi: "False",
  });
  // A button on that card: the same episode.
  const t = await env.tap("subs:sync:en:e5.502", "u9");
  assert.match(desc(t), /^🔧 Re-timing the English subtitles/);
  assert.equal(B.calls.at(-1).path === "subtitles" || B.calls.some((c) => c.path === "subtitles" && c.query.type === "episode" && c.query.id === "502"), true);
  // Asking for the same fix again right away.
  assert.match(desc(await env.ask({ title: "m:1", problem: "missing", language: "es" }, "u7")), /Found Spanish/);
  assert.match(desc(await env.ask({ title: "m:1", problem: "missing", language: "es" }, "u7")), /^I just did that one/);
  assert.match((await env.ask({ title: "Nothing Like This", problem: "missing" })).last().content, /can't find "Nothing Like This"/);
  assert.match((await env.ask({ title: "m:1", problem: "missing", language: "Klingonese" })).last().content, /don't know the language "Klingonese"/);
  // Language suggestions: the server's languages first.
  const ac = fakeInteraction({ options: { __focused: "" } });
  ac.options.getFocused = () => ({ name: "language", value: "" });
  await env.cmd.autocomplete(ac);
  assert.deepEqual(
    ac.log[0].c.map((x) => x.value),
    ["en", "es", "fr"],
  );
});
