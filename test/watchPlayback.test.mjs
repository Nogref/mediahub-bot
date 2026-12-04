// "What should I watch?" picks, and "why is it buffering?" in plain words.
import { test } from "node:test";
import assert from "node:assert/strict";
import { pickToWatch, wantedGenres, describeQuery, runtime } from "../dist/ai/watch.js";
import { fromTautulli, fromPlex, diagnose, streamsFor, playbackTools } from "../dist/ai/playback.js";

let rk = 1;
const item = (title, kind, genres, extra = {}) => ({
  kind,
  ratingKey: String(rk++),
  title,
  year: 2000 + rk,
  library: "Movies",
  genres,
  names: [title.toLowerCase()],
  rating: 7,
  duration: 100 * 60_000,
  contentRating: "PG-13",
  ...extra,
});
const LIB = [
  item("Superbad", "movie", ["Comedy"], { contentRating: "R", rating: 7.6 }),
  item("Paddington 2", "movie", ["Comedy", "Family", "Adventure"], { contentRating: "PG", rating: 8.4, duration: 103 * 60_000 }),
  item("Hereditary", "movie", ["Horror", "Mystery"], { contentRating: "R", rating: 7.3, duration: 127 * 60_000 }),
  item("Inception", "movie", ["Science Fiction", "Action", "Thriller"], { rating: 8.8, duration: 148 * 60_000 }),
  item("Interstellar", "movie", ["Science Fiction", "Drama", "Adventure"], { rating: 8.7, duration: 169 * 60_000 }),
  item("Severance", "show", ["Drama", "Mystery", "Sci-Fi & Fantasy"], { rating: 8.7, duration: 50 * 60_000, contentRating: "TV-MA" }),
  item("Bluey", "show", ["Animation", "Kids", "Family"], { rating: 9.3, duration: 8 * 60_000, contentRating: "TV-Y" }),
];
const fixed = () => 0.5;

test("watch: moods become genres; picks fit them, the kids filter, time limits and 'like'", () => {
  assert.deepEqual(wantedGenres({ mood: "something funny" }), ["comedy"]);
  assert.ok(wantedGenres({ mood: "mind-bending" }).includes("science fiction"));
  const funny = pickToWatch(LIB, { mood: "funny", random: fixed }).map((p) => p.item.title);
  assert.deepEqual(funny.sort(), ["Paddington 2", "Superbad"]);
  const kids = pickToWatch(LIB, { mood: "for the kids", random: fixed }).map((p) => p.item.title);
  assert.ok(kids.includes("Bluey") && kids.includes("Paddington 2"));
  assert.ok(!kids.includes("Superbad"), "rated R isn't for the kids");
  const short = pickToWatch(LIB, { mood: "sci-fi", maxMinutes: 150, kind: "movie", random: fixed }).map((p) => p.item.title);
  assert.deepEqual(short, ["Inception"]);
  const like = pickToWatch(LIB, { like: LIB[4], random: fixed }).map((p) => p.item.title);
  assert.ok(like.includes("Inception") && !like.includes("Interstellar"), "like Interstellar: not Interstellar itself");
  const more = pickToWatch(LIB, { mood: "funny", exclude: [`Superbad (${LIB[0].year})`], random: fixed }).map((p) => p.item.title);
  assert.ok(!more.includes("Superbad"));
  assert.equal(pickToWatch(LIB, {}).length, 5, "no conditions: five good ones");
  assert.equal(describeQuery({ mood: "funny", maxMinutes: 120, kind: "movie" }), "funny · under 2h 0m · movies");
  assert.equal(runtime(95 * 60_000), "1h 35m");
});

const T = (o) => ({
  user: "alice",
  friendly_name: "Alice",
  email: "alice@example.com",
  media_type: "movie",
  title: "Dune",
  year: 2021,
  product: "Plex for LG",
  player: "Living Room",
  state: "playing",
  progress_percent: 40,
  location: "wan",
  relayed: 0,
  bandwidth: 8000,
  transcode_decision: "direct play",
  video_decision: "direct play",
  audio_decision: "direct play",
  video_full_resolution: "4k",
  stream_video_full_resolution: "4k",
  video_codec: "hevc",
  stream_video_codec: "hevc",
  bitrate: 40000,
  stream_bitrate: 40000,
  quality_profile: "Original",
  ...o,
});
const act = (...sessions) => ({
  stream_count: sessions.length,
  stream_count_transcode: sessions.filter((s) => s.transcode_decision === "transcode").length,
  total_bandwidth: 20000,
  sessions,
});

test("playback: why it's converting or buffering, in plain words", () => {
  const server = { streams: 1, transcodes: 1 };
  const lowered = diagnose(
    fromTautulli(
      act(
        T({
          transcode_decision: "transcode",
          video_decision: "transcode",
          stream_video_full_resolution: "1080",
          stream_video_codec: "h264",
          quality_profile: "8 Mbps 1080p",
          stream_bitrate: 8000,
          transcode_speed: 2.4,
        }),
      ),
    ).streams[0],
    server,
  );
  assert.match(lowered.summary.join("\n"), /converting the video: 4K HEVC \(H\.265\) → 1080p H\.264/);
  assert.match(lowered.summary.join("\n"), /keeps up \(2\.4× real time\)/);
  assert.match(lowered.why.join(" "), /set to stream at 8 Mbps 1080p, lower than the file \(4K, 40 Mbps\)/);
  assert.match(lowered.tryThis.join(" "), /remote quality to Original/);

  const codec = diagnose(
    fromTautulli(act(T({ transcode_decision: "transcode", video_decision: "transcode", stream_video_full_resolution: "4k", stream_video_codec: "h264" })))
      .streams[0],
    server,
  );
  assert.match(codec.why.join(" "), /Plex for LG can't play HEVC \(H\.265\) video/);

  const burn = diagnose(
    fromTautulli(
      act(
        T({
          transcode_decision: "transcode",
          video_decision: "transcode",
          stream_video_codec: "hevc",
          subtitles: 1,
          subtitle_codec: "pgs",
          stream_subtitle_decision: "burn",
        }),
      ),
    ).streams[0],
    server,
  );
  assert.match(burn.why.join(" "), /subtitles \(picture-based PGS\) are being drawn into the picture/);
  assert.match(burn.tryThis.join(" "), /plain text \(SRT\)/);

  const relay = diagnose(fromTautulli(act(T({ relayed: 1 }))).streams[0], { streams: 1, transcodes: 0 });
  assert.match(relay.why.join(" "), /Plex Relay/);
  assert.match(relay.admin.join(" "), /Remote Access/);

  const slow = diagnose(
    fromTautulli(
      act(T({ transcode_decision: "transcode", video_decision: "transcode", stream_video_codec: "h264", transcode_speed: 0.7, transcode_hw_encoding: 0 })),
    ).streams[0],
    { streams: 3, transcodes: 3 },
  );
  assert.match(slow.summary.join("\n"), /can't keep up \(0\.7× real time\)/);
  assert.match(slow.why.join(" "), /3 streams are being converted at once/);
  assert.match(slow.admin.join(" "), /hardware-accelerated/);

  const direct = diagnose(fromTautulli(act(T({}))).streams[0], { streams: 1, transcodes: 0 });
  assert.match(direct.summary.join("\n"), /Playing directly/);
  assert.match(direct.why.join(" "), /their internet .* can't keep up with this file \(40 Mbps\)/);
  const home = diagnose(fromTautulli(act(T({ location: "lan" }))).streams[0], { streams: 1, transcodes: 0 });
  assert.match(home.why.join(" "), /Wi-Fi/);
});

test("playback: finding their stream (Plex account, email, name, or the title), and Plex's own sessions", () => {
  const { streams } = fromTautulli(act(T({}), T({ user: "bob", friendly_name: "Bob", email: "bob@x", title: "Heat", year: 1995 })));
  assert.deepEqual(
    streamsFor(streams, { plexUsername: "Alice" }).map((s) => s.what),
    ["Dune (2021)"],
  );
  assert.deepEqual(
    streamsFor(streams, { email: "bob@x" }).map((s) => s.what),
    ["Heat (1995)"],
  );
  assert.deepEqual(
    streamsFor(streams, { name: "Bob" }).map((s) => s.what),
    ["Heat (1995)"],
  );
  assert.deepEqual(
    streamsFor(streams, {}, "heat").map((s) => s.what),
    ["Heat (1995)"],
  );
  assert.deepEqual(streamsFor(streams, {}), [], "nobody named: nothing (never someone else's)");
  const plex = fromPlex([
    {
      type: "episode",
      grandparentTitle: "Severance",
      parentIndex: 2,
      index: 3,
      title: "Who Is Alive?",
      User: { title: "carol" },
      Player: { product: "Plex Web", title: "Chrome", state: "buffering", local: false },
      duration: 100,
      viewOffset: 25,
      Media: [{ videoResolution: "1080", videoCodec: "h264", bitrate: 6000 }],
      TranscodeSession: { videoDecision: "transcode", audioDecision: "copy", sourceVideoCodec: "hevc", videoCodec: "h264", speed: 0.9, height: 720 },
    },
  ]);
  assert.equal(plex.streams[0].what, "Severance S02E03 · Who Is Alive?");
  assert.equal(plex.streams[0].state, "buffering");
  assert.equal(plex.streams[0].progress, 25);
  assert.equal(plex.streams[0].video.toRes, "720p");
});

test("playback_check: members see only their own stream; admins everyone's; nothing playing", async () => {
  let data = act(T({}), T({ user: "bob", friendly_name: "Bob", email: "bob@x", title: "Heat", year: 1995 }));
  const [tool] = playbackTools({ tautulli: { activity: async () => data }, who: async (id) => (id === "u1" ? { plexUsername: "alice" } : {}) });
  const mine = await tool.run({}, { admin: false, convId: "c", userId: "u1" });
  assert.match(mine, /^Dune \(2021\) · playing\n/);
  assert.doesNotMatch(mine, /Heat|Bob/);
  await assert.rejects(tool.run({}, { admin: false, convId: "c", userId: "u9" }), /can't tell which stream is theirs/);
  assert.match(await tool.run({ title: "heat" }, { admin: false, convId: "c", userId: "u9" }), /^Heat \(1995\)/);
  const all = await tool.run({}, { admin: true, convId: "c", userId: "a" });
  assert.match(all, /Dune \(2021\) · playing · Alice/);
  assert.match(all, /Heat \(1995\) · playing · Bob/);
  const web = await tool.run({}, { admin: false, convId: "c", userId: "u1", web: true });
  assert.equal(web.card.embeds[0].title, "▶️ Dune (2021)");
  assert.ok(web.card.embeds[0].fields.some((f) => f.name === "Why"));
  assert.equal(web.live.poll, 10_000);
  data = act();
  assert.match(await tool.run({}, { admin: false, convId: "c", userId: "u1" }), /Nothing is playing/);
});
