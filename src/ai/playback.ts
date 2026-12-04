/**
 * "Why is it buffering?": looks at what someone is playing right now (from
 * Tautulli, or Plex itself) and explains it in plain words: is the server
 * converting the video, why (the app's quality setting, a device that can't
 * play HEVC, HDR, subtitles drawn into the picture), is it keeping up, is it
 * going through Plex's slow relay, and what to try. Members only ever see
 * their own stream; admins can see everyone's.
 */
import { ToolError, type ExtraTool, type ToolCtx } from "./tools.js";
import { bar, CardColors, type CardPayload } from "./lookupCards.js";
import type { TautulliActivity } from "../services/simple.js";
import { truncate } from "../core/discord.js";
import type { Json } from "../core/util.js";

export interface Stream {
  user: string;
  friendly?: string;
  email?: string;
  what: string;
  thumb?: string;
  player: string;
  state: string;
  progress?: number;
  remote: boolean;
  relayed: boolean;
  bandwidthKbps?: number;
  /** "direct play" | "direct stream" | "transcode". */
  decision: string;
  video: { decision: string; fromRes?: string; toRes?: string; fromCodec?: string; toCodec?: string; hdrToSdr?: boolean };
  audio: { decision: string; from?: string; to?: string };
  subtitle: { decision?: string; codec?: string; language?: string };
  qualityProfile?: string;
  bitrateKbps?: number;
  streamBitrateKbps?: number;
  speed?: number;
  throttled?: boolean;
  hw?: boolean;
}

export interface Server {
  streams: number;
  transcodes: number;
  bandwidthKbps?: number;
}

const num = (x: unknown) => (x === undefined || x === null || x === "" ? undefined : Number(x));
const decision = (d: unknown) => {
  const s = String(d ?? "").toLowerCase();
  return s === "copy" || s === "direct stream" ? "direct stream" : s === "transcode" ? "transcode" : s === "burn" ? "burn" : "direct play";
};
const res = (r: unknown) => {
  const s = String(r ?? "").toLowerCase();
  return !s ? undefined : s === "4k" || s === "2160" || s === "2160p" ? "4K" : /^\d+p?$/.test(s) ? `${s.replace(/p$/, "")}p` : s.toUpperCase();
};

/** Tautulli's get_activity → streams. */
export function fromTautulli(a: TautulliActivity): { streams: Stream[]; server: Server } {
  const streams = (a.sessions ?? []).map((s: Json): Stream => {
    const what =
      s.media_type === "episode"
        ? `${s.grandparent_title} S${String(s.parent_media_index ?? "?").padStart(2, "0")}E${String(s.media_index ?? "?").padStart(2, "0")}${s.title ? ` · ${s.title}` : ""}`
        : s.media_type === "track"
          ? `${s.grandparent_title ?? ""} – ${s.title}`
          : `${s.title}${s.year ? ` (${s.year})` : ""}`;
    const fromDr = String(s.video_dynamic_range ?? "");
    const toDr = String(s.stream_video_dynamic_range ?? "");
    return {
      user: String(s.user ?? s.username ?? ""),
      friendly: s.friendly_name,
      email: s.email,
      what,
      thumb: s.grandparent_thumb || s.thumb || undefined,
      player: [s.product, s.player && s.player !== s.product ? `on ${s.player}` : ""].filter(Boolean).join(" ") || "a Plex app",
      state: String(s.state ?? "playing"),
      progress: num(s.progress_percent),
      remote: s.location === "wan" || s.location === "cellular" || String(s.local) === "0",
      relayed: String(s.relayed) === "1",
      bandwidthKbps: num(s.bandwidth),
      decision: decision(s.transcode_decision),
      video: {
        decision: decision(s.stream_video_decision || s.video_decision),
        fromRes: res(s.video_full_resolution || s.video_resolution),
        toRes: res(s.stream_video_full_resolution || s.stream_video_resolution),
        fromCodec: s.video_codec ? String(s.video_codec).toLowerCase() : undefined,
        toCodec: s.stream_video_codec ? String(s.stream_video_codec).toLowerCase() : undefined,
        hdrToSdr: /hdr|dolby|dovi/i.test(fromDr) && /sdr/i.test(toDr),
      },
      audio: { decision: decision(s.stream_audio_decision || s.audio_decision), from: s.audio_codec, to: s.stream_audio_codec },
      subtitle: {
        decision: s.subtitles || s.stream_subtitle_decision ? decision(s.stream_subtitle_decision || s.subtitle_decision) : undefined,
        codec: s.subtitle_codec || undefined,
        language: s.subtitle_language || undefined,
      },
      qualityProfile: s.quality_profile || undefined,
      bitrateKbps: num(s.bitrate),
      streamBitrateKbps: num(s.stream_bitrate),
      speed: num(s.transcode_speed),
      throttled: String(s.transcode_throttled) === "1",
      hw: String(s.transcode_hw_encoding) === "1" || String(s.transcode_hw_decoding) === "1",
    };
  });
  return {
    streams,
    server: {
      streams: num(a.stream_count) ?? streams.length,
      transcodes: num(a.stream_count_transcode) ?? streams.filter((s) => s.decision === "transcode").length,
      bandwidthKbps: num(a.total_bandwidth),
    },
  };
}

/** Plex's /status/sessions → streams (less detail than Tautulli: no quality setting). */
export function fromPlex(sessions: Json[]): { streams: Stream[]; server: Server } {
  const streams = sessions.map((m): Stream => {
    const tc = m.TranscodeSession as Json | undefined;
    const media = (m.Media ?? [])[0] ?? {};
    const sub = ((media.Part ?? [])[0]?.Stream ?? []).find((x: Json) => x.streamType === 3 && x.selected);
    const what =
      m.type === "episode"
        ? `${m.grandparentTitle} S${String(m.parentIndex ?? "?").padStart(2, "0")}E${String(m.index ?? "?").padStart(2, "0")} · ${m.title}`
        : `${m.title}${m.year ? ` (${m.year})` : ""}`;
    const v = decision(tc?.videoDecision ?? "directplay");
    return {
      user: String(m.User?.title ?? ""),
      what,
      thumb: m.grandparentThumb || m.thumb,
      player: [m.Player?.product, m.Player?.title ? `on ${m.Player.title}` : ""].filter(Boolean).join(" ") || "a Plex app",
      state: String(m.Player?.state ?? "playing"),
      progress: m.duration ? Math.round((Number(m.viewOffset ?? 0) / Number(m.duration)) * 100) : undefined,
      remote: m.Player?.local === false || m.Session?.location === "wan",
      relayed: m.Player?.relayed === true,
      bandwidthKbps: num(m.Session?.bandwidth),
      decision: tc ? (v === "transcode" || decision(tc.audioDecision) === "transcode" ? "transcode" : "direct stream") : "direct play",
      video: {
        decision: v,
        fromRes: res(media.videoResolution),
        toRes: tc?.height ? res(`${tc.height}p`) : undefined,
        fromCodec: tc?.sourceVideoCodec ?? media.videoCodec,
        toCodec: tc?.videoCodec,
      },
      audio: { decision: decision(tc?.audioDecision ?? "directplay"), from: tc?.sourceAudioCodec ?? media.audioCodec, to: tc?.audioCodec },
      subtitle: {
        decision: tc?.subtitleDecision ? decision(tc.subtitleDecision) : sub ? "direct play" : undefined,
        codec: sub?.codec,
        language: sub?.language,
      },
      bitrateKbps: num(media.bitrate),
      speed: num(tc?.speed),
      throttled: tc?.throttled === true,
      hw: Boolean(tc?.transcodeHwEncoding || tc?.transcodeHwDecoding),
    };
  });
  return { streams, server: { streams: streams.length, transcodes: streams.filter((s) => s.decision === "transcode").length } };
}

const CODEC: Record<string, string> = { hevc: "HEVC (H.265)", h265: "HEVC (H.265)", av1: "AV1", vp9: "VP9", mpeg2video: "MPEG-2", vc1: "VC-1", h264: "H.264" };
const mbps = (kbps: number | undefined) => (kbps ? `${(kbps / 1000).toFixed(kbps >= 10_000 ? 0 : 1)} Mbps` : "");
const IMAGE_SUBS = /pgs|vobsub|dvd_subtitle|hdmv|dvb/i;

export interface Diagnosis {
  summary: string[];
  why: string[];
  tryThis: string[];
  admin: string[];
}

/** Why a stream might buffer or look bad, and what to try, in plain words. */
export function diagnose(s: Stream, server: Server): Diagnosis {
  const summary: string[] = [];
  const why: string[] = [];
  const tryThis: string[] = [];
  const admin: string[] = [];
  summary.push(`${s.remote ? "🌐 Watching over the internet" : "🏠 Watching at home"} · ${s.player}`);
  const v = s.video;
  const converting = v.decision === "transcode";
  if (converting) {
    const from = [v.fromRes, CODEC[v.fromCodec ?? ""] ?? v.fromCodec?.toUpperCase()].filter(Boolean).join(" ");
    const to = [v.toRes, CODEC[v.toCodec ?? ""] ?? v.toCodec?.toUpperCase()].filter(Boolean).join(" ");
    summary.push(`🔁 The server is converting the video${from || to ? `: ${from || "?"} → ${to || "?"}` : ""}`);
  } else if (s.decision === "direct stream") summary.push("✅ The video plays as it is (only the packaging or sound is adjusted)");
  else summary.push("✅ Playing directly: nothing is being converted");
  if (s.speed !== undefined && converting)
    summary.push(
      s.speed >= 1 || s.throttled
        ? `⚡ The server keeps up (${s.throttled ? "ahead, resting" : `${s.speed.toFixed(1)}× real time`})`
        : `🐢 The server can't keep up (${s.speed.toFixed(1)}× real time)`,
    );

  if (s.relayed) {
    why.push("It's going through Plex Relay, a slow backup path (a few Mbps at most), because the server can't be reached directly from outside.");
    admin.push('Plex → Settings → Remote Access should say "Fully accessible outside your network" (usually a port forward on the router).');
  }
  if (converting || s.subtitle.decision === "burn") {
    if (s.subtitle.decision === "burn") {
      why.push(
        `The subtitles${s.subtitle.codec ? ` (${IMAGE_SUBS.test(s.subtitle.codec) ? "picture-based " : ""}${s.subtitle.codec.toUpperCase()})` : ""} are being drawn into the picture, which makes the server convert the whole video.`,
      );
      tryThis.push("Turn subtitles off, or pick a plain text (SRT) subtitle track in the player. If there isn't a good one, ask me for better subtitles.");
    }
    const lowered = s.qualityProfile && !/original/i.test(s.qualityProfile);
    if (lowered) {
      why.push(
        `The app is set to stream at ${s.qualityProfile}, lower than the file${s.bitrateKbps ? ` (${[v.fromRes, mbps(s.bitrateKbps)].filter(Boolean).join(", ")})` : ""}, so the server shrinks it on the fly.`,
      );
      tryThis.push(
        s.remote
          ? "If their internet can take it, set the app's remote quality to Original / Maximum (Plex app → Settings → Quality). If it's low on purpose for a slow connection, that's fine as long as the server keeps up."
          : "Set the app's home streaming quality to Original / Maximum (Plex app → Settings → Quality).",
      );
    }
    const codecChange = v.fromCodec && v.toCodec && v.fromCodec !== v.toCodec && /hevc|h265|av1|vp9|mpeg2|vc1/i.test(v.fromCodec);
    if (converting && codecChange && !lowered) {
      why.push(
        `Their ${s.player.replace(/ on .*/, "")} can't play ${CODEC[v.fromCodec!] ?? v.fromCodec} video, so the server converts it to ${CODEC[v.toCodec!] ?? v.toCodec}.`,
      );
      tryThis.push(
        "A device or app that plays HEVC avoids it (most recent TVs, Apple TV, Nvidia Shield, newer Roku and Fire TV sticks). An admin can also get a copy that plays everywhere.",
      );
    }
    if (converting && v.hdrToSdr) {
      why.push("The video is HDR and their screen or app can't show HDR, so the server converts the colours too (heavy work).");
      tryThis.push("An HDR-capable TV or streaming box avoids it.");
    }
    if (converting && !why.length) why.push("The player asked for a converted version (its settings, or a format it can't play).");
  } else if (s.audio.decision === "transcode") {
    why.push(`Only the sound is converted (${s.audio.from ?? "?"} → ${s.audio.to ?? "?"}): light work, rarely the cause of buffering.`);
  }
  if (converting && s.speed !== undefined && s.speed < 1 && !s.throttled) {
    why.push(
      `The server can't convert fast enough (${s.speed.toFixed(1)}× real time), so playback catches up with it and stops to buffer${server.transcodes > 1 ? `; ${server.transcodes} streams are being converted at once` : ""}.`,
    );
    admin.push(
      s.hw
        ? "It's already using hardware conversion: too many conversions at once for this server."
        : "Turn on hardware-accelerated streaming in Plex (Settings → Transcoder), if the server has a GPU or Intel Quick Sync.",
    );
  }
  if (!converting && s.subtitle.decision !== "burn" && !s.relayed) {
    why.push(
      s.remote
        ? `Nothing is being converted, so the server isn't the bottleneck: if it buffers, their internet (or the server's upload) can't keep up with this file${s.bitrateKbps ? ` (${mbps(s.bitrateKbps)})` : ""}.`
        : "Nothing is being converted, so if it buffers it's most likely the Wi-Fi between their device and the router.",
    );
    tryThis.push(
      s.remote
        ? "Lower the app's remote quality (e.g. 8 Mbps 1080p): the server then converts it down to fit their connection."
        : "Try a wired connection, or the device closer to the router.",
    );
  }
  return { summary, why, tryThis, admin };
}

/** Which streams are this person's: by Plex account, email or name, else by the title they say they're watching. */
export function streamsFor(streams: Stream[], who: { plexUsername?: string; email?: string; name?: string }, title?: string): Stream[] {
  const eq = (a?: string, b?: string) => Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());
  const mine = streams.filter(
    (s) => eq(s.user, who.plexUsername) || eq(s.friendly, who.plexUsername) || eq(s.email, who.email) || eq(s.friendly, who.name) || eq(s.user, who.name),
  );
  const t = title?.trim().toLowerCase();
  const byTitle = (list: Stream[]) => (t ? list.filter((s) => s.what.toLowerCase().includes(t)) : list);
  if (mine.length) return t && byTitle(mine).length ? byTitle(mine) : mine;
  return t ? byTitle(streams) : [];
}

export interface PlaybackDeps {
  tautulli?: { activity(): Promise<TautulliActivity> };
  plex?: { sessions(): Promise<Json[]>; poster(thumb: string, width?: number, height?: number): Promise<Buffer> };
  /** Who's asking, for finding their stream. */
  who(userId: string): Promise<{ plexUsername?: string; email?: string; name?: string }>;
}

export function playbackTools(d: PlaybackDeps): ExtraTool[] {
  if (!d.tautulli && !d.plex) return [];
  async function now() {
    if (d.tautulli) return fromTautulli(await d.tautulli.activity());
    return fromPlex(await d.plex!.sessions());
  }
  return [
    {
      name: "playback_check",
      card: true,
      description:
        'For "it keeps buffering", "it looks blurry", "it stutters": looks at what they\'re playing right now and explains why (the server converting the video and why, their app\'s quality setting, subtitles, the connection, the server keeping up) with fixes in plain words. It needs to be playing. Admins can check anyone, or everyone.',
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", description: "What they're watching, if their stream can't be found by their account." },
          who: { type: "string", description: "Admins: whose stream (Plex user name); leave out for everyone's." },
        },
      },
      async run(a, ctx: ToolCtx) {
        const { streams, server } = await now();
        const title = a.title ? String(a.title) : undefined;
        let mine: Stream[];
        if (ctx.admin && !title && !a.who) mine = streams;
        else if (ctx.admin && a.who) mine = streamsFor(streams, { plexUsername: String(a.who), name: String(a.who) }, title);
        else mine = streamsFor(streams, await d.who(ctx.userId), title);
        const load = `${server.streams} stream${server.streams === 1 ? "" : "s"} on the server, ${server.transcodes} being converted${server.bandwidthKbps ? `, ${mbps(server.bandwidthKbps)} going out` : ""}.`;
        if (!streams.length) {
          const text = "Nothing is playing on the server right now. Ask them to start it, then check again while it's playing.";
          return ctx.web
            ? {
                text,
                card: {
                  embeds: [{ title: "⏹️ Nothing playing", description: "Start playing it, then ask me again while it's on screen.", color: CardColors.muted }],
                  components: [],
                },
              }
            : text;
        }
        if (!mine.length) {
          throw new ToolError(
            title
              ? `Nothing playing matches "${title}". Ask them for the exact title, or to start it again.`
              : "I can't tell which stream is theirs (their Plex account isn't linked to the bot). Ask what they're watching, then run playback_check again with title.",
          );
        }
        const parts = mine.slice(0, 4).map((s) => ({ s, d: diagnose(s, server) }));
        const text = [
          ...parts.map(
            ({ s, d: x }) =>
              `${s.what} · ${s.state}${ctx.admin ? ` · ${s.friendly ?? s.user}` : ""}\n${x.summary.join("\n")}\nWhy: ${x.why.join(" ") || "nothing wrong that I can see."}\nTry: ${x.tryThis.join(" ") || "nothing needed."}${x.admin.length ? `\nNeeds an admin: ${x.admin.join(" ")}` : ""}`,
          ),
          `Server: ${load}`,
        ].join("\n\n");
        if (!ctx.web) return text;
        const files: NonNullable<CardPayload["files"]> = [];
        const embeds = await Promise.all(
          parts.map(async ({ s, d: x }, k) => {
            let poster: string | undefined;
            if (s.thumb && d.plex) {
              const buf = await d.plex.poster(s.thumb, 160, 240).catch(() => undefined);
              if (buf?.length) {
                files.push({ attachment: buf, name: `now${k}.jpg` });
                poster = `attachment://now${k}.jpg`;
              }
            }
            const icon = s.state === "buffering" ? "⏳" : s.state === "paused" ? "⏸️" : "▶️";
            const fields = [
              ...(x.why.length ? [{ name: "Why", value: truncate(x.why.map((w) => `• ${w}`).join("\n"), 1024) }] : []),
              ...(x.tryThis.length ? [{ name: "Try this", value: truncate(x.tryThis.map((w) => `• ${w}`).join("\n"), 1024) }] : []),
              ...(x.admin.length
                ? [{ name: ctx.admin ? "For you (admin)" : "Needs the server's admin", value: truncate(x.admin.map((w) => `• ${w}`).join("\n"), 1024) }]
                : []),
            ];
            return {
              title: truncate(`${icon} ${s.what}`, 256),
              description: [...x.summary, s.progress !== undefined ? bar(s.progress) : "", ctx.admin ? `-# ${s.friendly ?? s.user}` : ""]
                .filter(Boolean)
                .join("\n"),
              color: x.why.some((w) => /can't keep up|Relay|drawn into/.test(w))
                ? CardColors.bad
                : s.video.decision === "transcode"
                  ? CardColors.wait
                  : CardColors.plex,
              ...(poster ? { thumbnail: { url: poster } } : {}),
              fields,
              footer: { text: load },
            };
          }),
        );
        return {
          text,
          card: { content: "🎞️ **Playback check** (updates while it's open)", embeds, components: [], files },
          live: { poll: 10_000 },
        };
      },
    },
  ];
}
