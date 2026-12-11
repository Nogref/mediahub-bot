import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSeerr } from "../dist/webhooks/seerr.js";
import { parseTautulli } from "../dist/webhooks/tautulli.js";
import { parseRadarr, parseSonarr, parseLidarr } from "../dist/webhooks/arr.js";
import { parseAurral } from "../dist/webhooks/aurral.js";
import { episodeRuns, renderSummary, renderSingle } from "../dist/notify/render.js";
import { HealthTracker, overall, instantViews } from "../dist/modules/statusBoard.js";
import { inviteIsValid, wizarrDate } from "../dist/services/wizarr.js";
import { normalizeTitle, Store } from "../dist/core/db.js";
import { Notifier } from "../dist/notify/notifier.js";
import { setAnnouncements } from "../dist/notify/announce.js";
import { fakeClient, fakeConfig, json } from "./helpers.mjs";

test("Seerr MEDIA_AVAILABLE becomes a confirming movie event", () => {
  const [ev] = parseSeerr({
    notification_type: "MEDIA_AVAILABLE",
    subject: "The Matrix (1999)",
    message: "Neo.",
    image: "https://image.tmdb.org/t/p/w600/x.jpg",
    media: { media_type: "movie", tmdbId: "603", tvdbId: "" },
    request: { request_id: "77" },
  });
  assert.equal(ev.type, "media");
  assert.equal(ev.title, "The Matrix");
  assert.equal(ev.year, 1999);
  assert.equal(ev.confirms, true);
  assert.deepEqual(ev.match, { kind: "movie", tmdbId: 603, tvdbId: undefined, seerrRequestId: 77 });
  assert.equal(ev.dedupeKey, "movie:tmdb:603");
  assert.deepEqual(parseSeerr({ notification_type: "MEDIA_AUTO_APPROVED" }), []);
});

test("Tautulli ignores playback and maps recently-added", () => {
  for (const action of ["play", "resume", "pause", "stop", "watched"]) assert.deepEqual(parseTautulli({ action, media_type: "movie", title: "X" }), []);
  const [movie] = parseTautulli({
    action: "created",
    media_type: "movie",
    title: "Heat",
    year: "1995",
    tmdb_id: "949",
    poster_url: "https://i.imgur.com/p.jpg",
  });
  assert.equal(movie.dedupeKey, "movie:tmdb:949");
  assert.equal(movie.confirms, true);
  const [ep] = parseTautulli({
    action: "created",
    media_type: "episode",
    show_name: "Severance",
    season_num: "2",
    episode_num: "3",
    episode_name: "Who Is Alive?",
  });
  assert.equal(ep.kind, "episode");
  assert.equal(ep.confirms, false, "single episodes never ping requesters");
  const [down] = parseTautulli({ action: "intdown" });
  assert.equal(down.type, "alert");
  assert.equal(down.level, "error");
  // Unfilled TMDB id in Tautulli comes through as an empty string.
  const [noId] = parseTautulli({ action: "created", media_type: "movie", title: "Heat", year: "1995", tmdb_id: "" });
  assert.equal(noId.dedupeKey, "movie:t:heat:1995");
});

test("*arr webhooks: imports announced, upgrades skipped, health → alerts", () => {
  assert.equal(parseRadarr({ eventType: "Download", isUpgrade: false, movie: { title: "Heat", year: 1995, tmdbId: 949 } })[0].dedupeKey, "movie:tmdb:949");
  assert.deepEqual(parseRadarr({ eventType: "Download", isUpgrade: true, movie: { title: "Heat" } }), []);
  assert.deepEqual(parseRadarr({ eventType: "Grab" }), []);
  assert.equal(parseRadarr({ eventType: "Test" })[0].type, "alert");
  const eps = parseSonarr({
    eventType: "Download",
    series: { title: "Severance" },
    episodes: [
      { seasonNumber: 2, episodeNumber: 1 },
      { seasonNumber: 2, episodeNumber: 2 },
    ],
  });
  assert.equal(eps.length, 2);
  const [alb] = parseLidarr({
    eventType: "Download",
    artist: { name: "Radiohead" },
    album: { id: 5, mbId: "rg-1", title: "OK Computer (Remastered)", releaseDate: "1997-05-21T00:00:00Z" },
  });
  assert.equal(alb.kind, "album");
  assert.equal(alb.confirms, true);
  assert.equal(alb.match.mbAlbumId, "rg-1");
  assert.equal(alb.dedupeKey, "album:radiohead:ok-computer");
  const [health] = parseLidarr({ eventType: "Health", level: "error", message: "Indexers unavailable", type: "IndexerStatusCheck" });
  assert.equal(health.level, "error");
});

test("Aurral request-available matches by artist + album", () => {
  const [ev] = parseAurral({ event: "notifyRequestAvailable", artist: "Radiohead", album: "OK Computer" });
  assert.equal(ev.dedupeKey, "album:radiohead:ok-computer");
  assert.deepEqual(parseAurral({ event: "notifyTrackAdded", artist: "x", track: "y" }), []);
});

test("episode runs collapse consecutive episodes", () => {
  const ev = (s, e) => ({ kind: "episode", season: s, episode: e });
  assert.equal(episodeRuns([ev(1, 3), ev(1, 1), ev(1, 2), ev(1, 5), ev(2, 1)]), "S01E01–E03, S01E05, S02E01");
});

test("summary embed groups by type and shows requesters", () => {
  const items = [
    { event: { kind: "movie", title: "Heat", year: 1995, source: "Radarr", dedupeKey: "a" }, requesters: ["u1"] },
    { event: { kind: "episode", title: "Severance", groupTitle: "Severance", season: 2, episode: 1, source: "Sonarr", dedupeKey: "b" }, requesters: [] },
    { event: { kind: "episode", title: "Severance", groupTitle: "Severance", season: 2, episode: 2, source: "Sonarr", dedupeKey: "c" }, requesters: [] },
    { event: { kind: "album", title: "OK Computer", subtitle: "Radiohead", source: "Lidarr", dedupeKey: "d" }, requesters: [] },
  ];
  const e = json(renderSummary(items));
  assert.match(e.title, /4 new additions/);
  assert.match(e.description, /\*\*🎬 Movies\*\*\n• Heat \(1995\) — requested by <@u1>/);
  assert.match(e.description, /Severance — S02E01–E02 \(2 episodes\)/);
  assert.match(e.description, /OK Computer — Radiohead/);
  const single = json(renderSingle(items[0]));
  assert.equal(single.fields[0].value, "<@u1>");
});

test("health tracker debounces down and reports recovery once", () => {
  const persisted = [];
  const t = new HealthTracker(2, 2000, new Map([["lidarr", { up: true, changedAt: 0 }]]), (k, up) => persisted.push([k, up]));
  const fail = [{ key: "lidarr", name: "Lidarr", ok: false, latencyMs: 5000, error: "timeout" }];
  const ok = [{ key: "lidarr", name: "Lidarr", ok: true, latencyMs: 30 }];
  let r = t.evaluate(fail, 1000);
  assert.equal(r.views[0].state, "flaky");
  assert.equal(r.transitions.length, 0);
  r = t.evaluate(fail, 2000);
  assert.equal(r.views[0].state, "down");
  assert.deepEqual(r.transitions, [{ name: "Lidarr", up: false, error: "timeout" }]);
  r = t.evaluate(fail, 3000);
  assert.equal(r.transitions.length, 0, "no repeat while still down");
  r = t.evaluate(ok, 62_000);
  assert.equal(r.transitions[0].up, true);
  assert.equal(r.transitions[0].downForMs, 60_000);
  assert.deepEqual(persisted, [
    ["lidarr", false],
    ["lidarr", true],
  ]);
  assert.match(overall(instantViews([{ key: "a", name: "A", ok: true, latencyMs: 3000 }], 2000)).summary, /Degraded/);
});

test("first-ever check of a down service sets state without a heads-up", () => {
  const t = new HealthTracker(1, 2000, new Map(), () => {});
  const r = t.evaluate([{ key: "x", name: "X", ok: false, latencyMs: 1, error: "e" }]);
  assert.equal(r.views[0].state, "down");
  assert.equal(r.transitions.length, 0);
});

test("Wizarr validity: naive timestamps are UTC, unlimited used invites stay valid", () => {
  const now = Date.parse("2026-11-19T12:00:00Z");
  assert.equal(wizarrDate("2026-11-19T13:00:00"), Date.parse("2026-11-19T13:00:00Z"));
  assert.equal(inviteIsValid({ status: "pending", expires: "2026-11-19T11:00:00" }, now), false);
  assert.equal(inviteIsValid({ status: "pending", expires: null }, now), true);
  assert.equal(inviteIsValid({ status: "used", unlimited: false }, now), false);
  assert.equal(inviteIsValid({ status: "used", unlimited: true }, now), true);
});

test("normalizeTitle strips edition noise", () => {
  assert.equal(normalizeTitle("OK Computer (Remastered 2009)"), "ok computer");
  assert.equal(normalizeTitle("Beyoncé & Jay-Z"), "beyonce and jay z");
});

test("notifier: nothing public while announcements are off; when on, batches and dedupes, and never @s requesters", async () => {
  const cfg = fakeConfig();
  const store = new Store(cfg.dataDir);
  const client = fakeClient();
  const n = new Notifier(client, store, cfg);
  store.addRequest({ discordUserId: "u1", kind: "movie", target: "seerr", title: "The Matrix", tmdbId: 603 });

  // Off (the default): admin alerts still go out, new media isn't posted.
  n.publish(parseRadarr({ eventType: "Download", movie: { title: "The Matrix", year: 1999, tmdbId: 603 } }));
  n.publish(parseLidarr({ eventType: "Health", level: "warning", message: "Disk low", type: "Disk" }));
  await n.flush("c-notify");
  await n.flush("c-admin");
  assert.equal(client.sent.length, 1);
  assert.match(json(client.sent[0].payload.embeds[0]).title, /Lidarr health issue/);
  assert.equal(client.sent[0].channelId, "c-admin");

  setAnnouncements(store, true);
  n.publish(parseRadarr({ eventType: "Download", movie: { title: "The Matrix", year: 1999, tmdbId: 603 } }));
  n.publish(parseSonarr({ eventType: "Download", series: { title: "Severance" }, episodes: [{ seasonNumber: 2, episodeNumber: 1 }] }));
  await n.flush("c-notify");
  const media = client.sent.at(-1).payload;
  assert.equal(client.sent.at(-1).channelId, "c-notify");
  assert.equal(media.content, undefined);
  assert.match(json(media.embeds[0]).title, /2 new additions/);
  assert.doesNotMatch(JSON.stringify(media), /<@u1>/, "requesters get a DM instead");
  assert.equal(store.pendingRequests().length, 1, "the request tracker marks it done, not the notifier");

  // Seerr confirms it later: already announced, nothing more to post.
  n.publish(
    parseSeerr({
      notification_type: "MEDIA_AVAILABLE",
      subject: "The Matrix (1999)",
      media: { media_type: "movie", tmdbId: "603" },
      request: { request_id: "77" },
    }),
  );
  await n.flush("c-notify");
  assert.equal(client.sent.length, 2);
  n.stop();
  store.close();
});

test("Seerr issue webhooks: created → admin alert, resolved → issue event", () => {
  const [created] = parseSeerr({
    notification_type: "ISSUE_CREATED",
    subject: "Heat (1995)",
    message: "No sound",
    issue: { issue_id: "4", issue_type: "AUDIO", reportedBy_username: "sam" },
  });
  assert.equal(created.type, "alert");
  assert.match(created.title, /New audio issue: Heat \(1995\)/);
  assert.equal(created.dedupeKey, "seerr:issue:4");
  const [resolved] = parseSeerr({ notification_type: "ISSUE_RESOLVED", issue: { issue_id: "4" } });
  assert.deepEqual({ type: resolved.type, action: resolved.action, issueId: resolved.issueId }, { type: "issue", action: "resolved", issueId: 4 });
});

test("setup: GUILD_ID resolution and registration hints", async () => {
  const { resolveGuild, registrationHint, inviteUrl } = await import("../dist/core/setup.js");
  const home = { id: "111", name: "Home" };
  assert.equal(resolveGuild("111", [home]).kind, "ok");
  const fb = resolveGuild("999", [home]);
  assert.equal(fb.kind, "fallback");
  assert.equal(fb.guild.id, "111");
  assert.equal(resolveGuild("999", []).kind, "none");
  assert.equal(resolveGuild("999", [home, { id: "222", name: "Other" }]).kind, "ambiguous");
  assert.match(registrationHint(50001, "42"), /applications\.commands.*client_id=42/);
  assert.match(registrationHint(10004, "42"), /Copy Server ID/);
  assert.match(inviteUrl("42"), /scope=bot%20applications\.commands&permissions=343865945088$/);
});

test("welcome post: links fill in (with buttons), and lines for links that aren't set are left out", async () => {
  const { DEFAULT_POSTS, renderPost } = await import("../dist/modules/posts.js");
  const withLinks = renderPost("welcome", DEFAULT_POSTS.welcome, { server: "Nogref", requests: "https://nogref.com", aurral: "https://music.nogref.com" });
  const text = withLinks.embeds.map((e) => e.toJSON().description).join("\n");
  assert.match(text, /🎬 \*\*Request on the web:\*\* https:\/\/nogref\.com/);
  assert.match(text, /🎵 \*\*Music:\*\* https:\/\/music\.nogref\.com/);
  assert.match(text, /Requesting on https:\/\/nogref\.com works too/);
  assert.match(text, /`\/redownload start`.*\n`\/missing`.*\n`\/report`/);
  const buttons = withLinks.components[0].toJSON().components;
  assert.deepEqual(
    buttons.map((b) => b.url ?? b.custom_id),
    ["https://nogref.com", "https://music.nogref.com", "optin:open", "posts:plezy"],
  );

  const bare = renderPost("welcome", DEFAULT_POSTS.welcome, { server: "Nogref" });
  const plain = bare.embeds.map((e) => e.toJSON().description).join("\n");
  assert.doesNotMatch(plain, /\{requests\}|\{music\}|Request on the web|\*\*Music:\*\*|Requesting on/);
  assert.match(plain, /`\/aurral` gets you your own login/);
  assert.deepEqual(
    bare.components[0].toJSON().components.map((b) => b.custom_id),
    ["optin:open", "posts:plezy"],
  );
});

test("config: a pasted NAME=value line is read as just the value", async () => {
  const { loadConfig } = await import("../dist/config.js");
  const keep = { ...process.env };
  try {
    Object.assign(process.env, {
      DISCORD_TOKEN: "t",
      GUILD_ID: "1",
      DATA_DIR: "/tmp/nonexistent-cfg",
      OPENWEBUI_URL: "http://owui:8080",
      OPENWEBUI_API_KEY: "sk-1",
      OPENWEBUI_MODEL: "OPENWEBUI_MODEL=plex-assistant",
    });
    assert.equal(loadConfig().ai.model, "plex-assistant");
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k];
    Object.assign(process.env, keep);
  }
});

test("config: Discord is optional; email, ntfy, alert levels and automations are read", async () => {
  const { loadConfig } = await import("../dist/config.js");
  const keep = { ...process.env };
  const set = (vars) => {
    for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k];
    for (const k of ["DISCORD_TOKEN", "GUILD_ID"]) delete process.env[k];
    Object.assign(process.env, { DATA_DIR: "/tmp/nonexistent-cfg" }, vars);
  };
  try {
    set({});
    const bare = loadConfig();
    assert.equal(bare.discordToken, undefined);
    assert.equal(bare.guildId, "website");
    assert.equal(bare.email, undefined);
    assert.equal(bare.ntfy, undefined);
    assert.deepEqual(bare.alerts, { emailLevel: "info", pushLevel: "warn", digestMinutes: 5 });
    assert.equal(bare.auto.queueDoctor, true);
    assert.deepEqual(bare.auto.languages, ["English"]);
    // A token without a server is a mistake worth stopping for.
    set({ DISCORD_TOKEN: "t" });
    assert.throws(() => loadConfig(), /GUILD_ID is missing/);
    set({
      SMTP_HOST: "smtp.example.com",
      SMTP_PORT: "465",
      SMTP_USER: "bot@example.com",
      SMTP_PASSWORD: "pw",
      ADMIN_EMAIL: "a@x.com, b@x.com",
      NTFY_TOPIC: "adm",
      ALERT_PUSH_LEVEL: "errors",
      AUTO_QUEUE_DOCTOR: "false",
      AUTO_GOOD_LANGUAGES: "English, Spanish",
    });
    const c = loadConfig();
    assert.deepEqual(c.email, {
      host: "smtp.example.com",
      port: 465,
      secure: true,
      user: "bot@example.com",
      password: "pw",
      from: "bot@example.com",
      adminTo: ["a@x.com", "b@x.com"],
    });
    assert.deepEqual(c.ntfy, { url: "https://ntfy.sh", topic: "adm", token: undefined });
    assert.equal(c.alerts.pushLevel, "error");
    assert.equal(c.auto.queueDoctor, false);
    assert.deepEqual(c.auto.languages, ["English", "Spanish"]);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k];
    Object.assign(process.env, keep);
  }
});

test("people: website people are named, never @mentioned, pinged or DMed", async () => {
  const { mention, pingable, isWebUser, setWebNames } = await import("../dist/core/people.js");
  const { dm } = await import("../dist/core/discord.js");
  setWebNames((id) => (id === "web:w1" ? "Wendy" : undefined));
  assert.equal(mention("123"), "<@123>");
  assert.equal(mention("web:w1"), "**Wendy** (website)");
  assert.equal(mention("web:zz"), "**a website user** (website)");
  assert.deepEqual(pingable("123", "web:w1", undefined), ["123"]);
  assert.equal(isWebUser("web:w1"), true);
  let fetched = false;
  assert.equal(
    await dm(
      {
        users: {
          fetch: async () => {
            fetched = true;
          },
        },
      },
      "web:w1",
      "hi",
    ),
    false,
  );
  assert.equal(fetched, false);
});

// ---- Cleanuparr ---------------------------------------------------------------------------------

test("Cleanuparr: Gotify, Apprise and Discord-shaped notifications all read the same; removals alert, strikes don't", async () => {
  const { parseCleanuparr, cleanuparrEvent, readCleanuparr } = await import("../dist/webhooks/cleanuparr.js");
  // Exactly what Cleanuparr's Gotify provider sends: description, then "**Key:** value" paragraphs.
  const gotify = {
    title: "Deleting item from queue with reason: FailedImport",
    message:
      "Dune.Part.Two.2024.1080p.WEB-DL.x264-GRP\n\n**Reason:** FailedImport\n\n**Removed from client?:** True\n\n**Hash:** abcdef0123\n\n**Instance type:** Radarr\n\n**Url:** http://radarr:7878/",
    priority: 5,
    extras: { "client::display": { contentType: "text/markdown" } },
  };
  const evs = parseCleanuparr(gotify);
  assert.equal(evs.length, 2);
  const [ev, alert] = evs;
  assert.equal(ev.type, "cleanuparr");
  assert.equal(ev.kind, "removed");
  assert.equal(ev.reason, "FailedImport");
  assert.equal(ev.item, "Dune.Part.Two.2024.1080p.WEB-DL.x264-GRP");
  assert.equal(ev.hash, "abcdef0123");
  assert.equal(ev.app, "radarr");
  assert.equal(ev.removedFromClient, true);
  assert.equal(alert.type, "alert");
  assert.match(alert.title, /Cleanuparr removed Dune\.Part\.Two.*\(Radarr\)/);
  assert.match(alert.message, /couldn't be imported/);

  // Apprise (API mode): "Key: value" lines; a release name with a colon stays the description.
  const apprise = {
    title: "Strike received with reason: Stalled",
    body: "Show: The Return S01E02 1080p\n\nStrike type: Stalled\nStrike count: 2\nHash: FFEE\nInstance type: Sonarr\nUrl: http://sonarr:8989/\nRule name: Public\n",
    type: "warning",
    format: "text",
  };
  const strike = cleanuparrEvent(apprise);
  assert.equal(strike.kind, "strike");
  assert.equal(strike.item, "Show: The Return S01E02 1080p");
  assert.equal(strike.strikes, 2);
  assert.equal(strike.hash, "ffee");
  assert.equal(strike.app, "sonarr");
  assert.equal(strike.fields["rule name"], "Public");
  assert.equal(parseCleanuparr(apprise).length, 1, "strikes are acted on, not posted");

  // Discord's embed shape.
  const discord = readCleanuparr({
    embeds: [{ title: "Imported a download the arr had blocked", description: "X.Release", fields: [{ name: "Hash", value: "aa" }] }],
  });
  assert.deepEqual(discord, { title: "Imported a download the arr had blocked", description: "X.Release", fields: { hash: "aa" } });
  assert.match(parseCleanuparr({ embeds: [discord && { ...discord, fields: [] }] })[1].title, /Cleanuparr imported X\.Release/);

  // The Test button, and things it doesn't know.
  const test1 = parseCleanuparr({ title: "Test Notification from Cleanuparr", message: "This is a test notification.\n\n**Provider type:** Gotify" });
  assert.equal(test1[0].kind, "test");
  assert.match(test1[1].title, /Cleanuparr is connected/);
  assert.deepEqual(parseCleanuparr({ hello: "world" }), []);
  assert.equal(cleanuparrEvent({ title: "Something new", message: "x" }).kind, "other");
});
