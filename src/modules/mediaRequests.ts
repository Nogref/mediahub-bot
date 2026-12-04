/**
 * /request movie <query> and /request series <query> → Seerr.
 *
 * No approval queue, no quotas: Seerr auto-approves everything the bot sends
 * (the API key acts as Seerr's admin), and Radarr/Sonarr take it from there.
 * The member gets a live tracker by DM (src/requests).
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  type ChatInputCommandInteraction,
  type MessageComponentInteraction,
} from "discord.js";
import { Colors, truncate, yearOf } from "../core/discord.js";
import type { ModuleFactory } from "../core/module.js";
import { MediaStatus, posterUrl, type SeerrCollection, type SeerrMediaInfo, type SeerrMediaType, type SeerrSearchResult } from "../services/seerr.js";
import { askHelperRow } from "../ai/pointer.js";

const MAX_RESULTS = 5;
const PARENT = { parent: "request", parentDescription: "Ask for a movie, TV show or album" } as const;

interface StatusInfo {
  label: string;
  color: number;
  requestable: boolean;
  alreadyRequested: boolean;
}

export function seerrStatus(mi: SeerrMediaInfo | undefined): StatusInfo {
  switch (mi?.status) {
    case MediaStatus.AVAILABLE:
      return { label: "✅ Already in the library", color: Colors.ok, requestable: false, alreadyRequested: false };
    case MediaStatus.PARTIALLY_AVAILABLE:
      return { label: "🟡 Partly in the library — request the rest", color: Colors.warn, requestable: true, alreadyRequested: false };
    case MediaStatus.PENDING:
    case MediaStatus.PROCESSING:
      return { label: "⏳ Already requested — on its way", color: Colors.info, requestable: true, alreadyRequested: true };
    case MediaStatus.BLOCKLISTED:
      return { label: "🚫 Can't be requested", color: Colors.muted, requestable: false, alreadyRequested: false };
    default:
      return { label: "➕ Not requested yet", color: Colors.muted, requestable: true, alreadyRequested: false };
  }
}

const titleOf = (r: { title?: string; name?: string }) => r.title ?? r.name ?? "Untitled";
const yearFor = (r: { releaseDate?: string; firstAirDate?: string }) => yearOf(r.releaseDate ?? r.firstAirDate);

export const mediaRequests: ModuleFactory = ({ services, store, bus, cfg }) => {
  const seerr = services.seerr;
  if (!seerr) return null;

  async function search(i: ChatInputCommandInteraction, type: SeerrMediaType) {
    const query = i.options.getString("query", true).trim();
    await i.deferReply({ flags: MessageFlags.Ephemeral });

    const results = (await seerr!.search(query))
      .filter((r): r is SeerrSearchResult & { mediaType: SeerrMediaType } => r.mediaType === type)
      .slice(0, MAX_RESULTS);
    const noun = type === "movie" ? "movies" : "series";
    if (!results.length) {
      await i.editReply({
        content: `🔍 No ${noun} found for **${truncate(query, 80)}**. Try a different spelling or add the year.`,
        components: askHelperRow(cfg, `I searched for the ${noun} "${query}" with /request and nothing came up. Can you help me find it?`),
      });
      return;
    }

    const embeds = results.map((r, idx) => {
      const st = seerrStatus(r.mediaInfo);
      const year = yearFor(r);
      const e = new EmbedBuilder()
        .setColor(st.color)
        .setTitle(truncate(`${idx + 1}. ${titleOf(r)}${year ? ` (${year})` : ""}`, 256))
        .setDescription(`${st.label}\n${truncate(r.overview, 220) || "*No overview.*"}`);
      const poster = posterUrl(r.posterPath, "w185");
      if (poster) e.setThumbnail(poster);
      const link = seerr!.webUrl(type, r.id);
      if (link) e.setURL(link);
      return e;
    });

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      results.map((r, idx) => {
        const st = seerrStatus(r.mediaInfo);
        // Already asked for by someone: the same button gives them their own live tracker.
        const b = new ButtonBuilder()
          .setCustomId(`seerr:${type}:${r.id}`)
          .setLabel(truncate(`${st.alreadyRequested ? "Notify me: " : ""}${idx + 1}. ${titleOf(r)}`, 80));
        if (st.alreadyRequested) b.setEmoji("🔔");
        return b
          .setStyle(st.alreadyRequested ? ButtonStyle.Secondary : st.requestable ? ButtonStyle.Primary : ButtonStyle.Success)
          .setDisabled(!st.requestable);
      }),
    );

    await i.editReply({
      content: `Results for **${truncate(query, 80)}**. Pick one to request it:`,
      embeds,
      components: [row],
    });
  }

  type Placed =
    | { kind: "tracked"; id: number; note?: string; madeSeerrRequest?: number; nothingLeft?: boolean }
    | { kind: "available" }
    | { kind: "nothing" }
    | { kind: "refused"; message: string };

  /** Asks Seerr for one title for this person and starts following it (a tracked request), or says why not. */
  async function place(userId: string, type: SeerrMediaType, tmdbId: number) {
    const details = await seerr!.details(type, tmdbId);
    const title = titleOf(details);
    const year = yearFor(details);
    const label = `${title}${year ? ` (${year})` : ""}`;
    const poster = posterUrl(details.posterPath);
    const tvdbId = details.externalIds?.tvdbId;
    const status = details.mediaInfo?.status;
    const follow = (seerrRequestId?: number) =>
      store.addRequest({
        discordUserId: userId,
        kind: type === "movie" ? "movie" : "tv",
        target: "seerr",
        title,
        year,
        tmdbId,
        tvdbId,
        seerrRequestId,
        posterUrl: poster,
      });
    const result = (placed: Placed) => ({ details, label, poster, placed });
    if (status === MediaStatus.AVAILABLE) return result({ kind: "available" });
    const seerrUserId = await seerr!.userIdForDiscord(userId);
    const outcome = await seerr!.createRequest({ mediaType: type, mediaId: tmdbId, tvdbId, userId: seerrUserId });
    switch (outcome.kind) {
      case "created":
        return result({ kind: "tracked", id: follow(outcome.request.id), madeSeerrRequest: outcome.request.id });
      case "duplicate":
        return result({
          kind: "tracked",
          id: follow(details.mediaInfo?.requests?.[0]?.id),
          note: "Someone else asked for it first, so it's already on its way.",
        });
      case "nothing-left":
        if (status !== undefined && status !== MediaStatus.UNKNOWN) {
          return result({
            kind: "tracked",
            id: follow(details.mediaInfo?.requests?.[0]?.id),
            note: "Everything that's out is already here or on its way.",
            nothingLeft: true,
          });
        }
        return result({ kind: "nothing" });
      case "refused":
        return result({ kind: "refused", message: outcome.message });
    }
  }

  async function pick(i: MessageComponentInteraction) {
    const [, type, idRaw] = i.customId.split(":") as [string, SeerrMediaType, string];
    const tmdbId = Number(idRaw);
    await i.deferUpdate();
    await i.editReply({ content: "⏳ Sending your request…", embeds: [], components: [] });

    const { label, poster, placed } = await place(i.user.id, type, tmdbId);
    const card = (color: number, heading: string, body: string) => {
      const e = new EmbedBuilder()
        .setColor(color)
        .setTitle(truncate(`${heading}: ${label}`, 256))
        .setDescription(body);
      if (poster) e.setThumbnail(poster);
      const link = seerr!.webUrl(type, tmdbId);
      if (link) e.setURL(link);
      return e;
    };

    /** Hands over to the live tracker (DM + this reply). */
    const tracked = async (id: number, note?: string, fallback?: EmbedBuilder, madeSeerrRequest?: number) => {
      await i.editReply({ content: "✅ Requested! Setting up your tracker…", embeds: [], components: [] });
      if (!bus.emit("request-created", { id, reply: i, note, madeSeerrRequest })) {
        await i.editReply({ content: "", embeds: [fallback ?? card(Colors.ok, "📨 Requested", "It's on its way. `/requests` shows how it's going.")] });
      }
    };

    switch (placed.kind) {
      case "available":
        await i.editReply({ content: "", embeds: [card(Colors.ok, "✅ Already in the library", "It's on Plex right now. Enjoy!")] });
        return;
      case "tracked":
        await tracked(
          placed.id,
          placed.note,
          placed.nothingLeft ? card(Colors.info, "✅ Nothing left to request", "Everything that's out is already here or on its way.") : undefined,
          placed.madeSeerrRequest,
        );
        return;
      case "nothing":
        await i.editReply({ content: "", embeds: [card(Colors.info, "✅ Nothing left to request", "Everything that's out is already here or on its way.")] });
        return;
      case "refused":
        await i.editReply({
          content: "",
          embeds: [card(Colors.bad, "🚫 Couldn't request this", truncate(placed.message, 500) || "Please try again later, or ask an admin.")],
        });
        return;
    }
  }

  // ---- collections: every movie in a series of films -----------------------------------------

  /** The collection a search points to: a collection result, or the one its top movies belong to. */
  async function findCollection(query: string): Promise<SeerrCollection | undefined> {
    const results = await seerr!.search(query);
    const direct = results.find((r) => r.mediaType === "collection");
    if (direct) return seerr!.collection(direct.id);
    for (const r of results.filter((x) => x.mediaType === "movie").slice(0, 4)) {
      const d = await seerr!.details("movie", r.id).catch(() => undefined);
      if (d?.collection?.id) return seerr!.collection(d.collection.id);
    }
    return undefined;
  }

  const partLine = (p: SeerrSearchResult) => {
    const st = p.mediaInfo?.status;
    const y = yearFor(p);
    const future = p.releaseDate && Date.parse(p.releaseDate) > Date.now();
    const icon =
      st === MediaStatus.AVAILABLE
        ? "✅"
        : st === MediaStatus.PARTIALLY_AVAILABLE
          ? "🟡"
          : st === MediaStatus.PENDING || st === MediaStatus.PROCESSING
            ? "⏳"
            : future
              ? "🗓️"
              : "➕";
    const note =
      st === MediaStatus.AVAILABLE ? "" : st === MediaStatus.PENDING || st === MediaStatus.PROCESSING ? " · requested" : future ? " · not out yet" : "";
    return `${icon} ${titleOf(p)}${y ? ` (${y})` : ""}${note}`;
  };
  const notOnPlex = (c: SeerrCollection) =>
    c.parts.filter((p) => p.mediaInfo?.status !== MediaStatus.AVAILABLE && p.mediaInfo?.status !== MediaStatus.BLOCKLISTED);
  const byDate = (c: SeerrCollection) => [...c.parts].sort((a, b) => Date.parse(a.releaseDate ?? "9999") - Date.parse(b.releaseDate ?? "9999"));

  function collectionCard(c: SeerrCollection, done?: string) {
    const missing = notOnPlex(c);
    const have = c.parts.length - missing.length;
    const e = new EmbedBuilder()
      .setColor(missing.length ? Colors.info : Colors.ok)
      .setTitle(truncate(`📚 ${c.name}`, 256))
      .setDescription(truncate(`${c.overview ? `${truncate(c.overview, 300)}\n\n` : ""}${byDate(c).map(partLine).join("\n")}`, 4000))
      .setFooter({ text: `${have} of ${c.parts.length} on Plex` });
    const poster = posterUrl(c.posterPath, "w185");
    if (poster) e.setThumbnail(poster);
    const components =
      missing.length && !done
        ? [
            new ActionRowBuilder<ButtonBuilder>().addComponents(
              new ButtonBuilder()
                .setCustomId(`seerrc:${c.id}`)
                .setLabel(`Request the ${missing.length} not on Plex`)
                .setEmoji("📥")
                .setStyle(ButtonStyle.Primary),
            ),
          ]
        : [];
    return { content: done ?? (missing.length ? "" : "✅ The whole collection is on Plex."), embeds: [e], components };
  }

  async function collectionSearch(i: ChatInputCommandInteraction) {
    const query = i.options.getString("query", true).trim();
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const c = await findCollection(query);
    if (!c) {
      await i.editReply({ content: `I couldn't find a collection for **${truncate(query, 80)}**. Try the name of one of its movies, like "Harry Potter".` });
      return;
    }
    await i.editReply(collectionCard(c));
  }

  /** "Request the N not on Plex": each one tracked, with its own live tracker. */
  async function pickCollection(i: MessageComponentInteraction) {
    const id = Number(i.customId.split(":")[1]);
    await i.deferUpdate();
    const c = await seerr!.collection(id);
    const wanted = notOnPlex(c);
    await i.editReply({ ...collectionCard(c, `⏳ Requesting ${wanted.length} movie${wanted.length === 1 ? "" : "s"}…`) });
    const lines: string[] = [];
    // In a chat (the website, or a DM with the AI helper) each movie gets its own live tracker card under this one.
    const homes = i as unknown as {
      followUp(p: unknown): Promise<{ id: string }>;
      trackerHomeFor?(messageId: string, requestId: number): unknown;
      isWebCard?(): boolean;
    };
    const inChat = typeof homes.trackerHomeFor === "function";
    for (const p of byDate({ ...c, parts: wanted })) {
      try {
        const { label, placed } = await place(i.user.id, "movie", p.id);
        if (placed.kind !== "tracked") {
          lines.push(
            placed.kind === "available"
              ? `✅ ${label} is already on Plex`
              : placed.kind === "refused"
                ? `🚫 ${label}: ${truncate(placed.message, 120)}`
                : `✅ ${label}: nothing left to request`,
          );
          continue;
        }
        lines.push(`📨 ${label}${placed.note ? " (someone already asked: you'll get updates too)" : ""}`);
        let reply: unknown;
        if (inChat) {
          const msg = await homes.followUp({ content: `⏳ ${label}…` });
          reply = {
            editReply: (x: unknown) => i.webhook.editMessage(msg.id, x as never),
            trackerHome: (requestId: number) => homes.trackerHomeFor!(msg.id, requestId),
          };
        }
        bus.emit("request-created", { id: placed.id, reply, note: placed.note, madeSeerrRequest: placed.madeSeerrRequest });
      } catch (err) {
        lines.push(`⚠️ ${titleOf(p)}: ${truncate((err as Error).message, 120)}`);
      }
    }
    const fresh = await seerr!.collection(id).catch(() => c);
    const where = inChat ? "Each one has a live tracker below." : "Each one has a live tracker in your DMs.";
    await i.editReply({
      ...collectionCard(fresh, `✅ Requested ${c.name}. ${where}`),
      embeds: [
        ...collectionCard(fresh).embeds,
        new EmbedBuilder().setColor(Colors.ok).setDescription(truncate(lines.join("\n") || "Nothing needed requesting.", 4000)),
      ],
    });
  }

  return {
    name: "media-requests",
    subcommands: [
      {
        ...PARENT,
        name: "movie",
        description: "Ask for a movie. I'll DM you as it downloads",
        build: (b) => b.addStringOption((o) => o.setName("query").setDescription("Movie title, optionally with year").setRequired(true).setMaxLength(100)),
        execute: (i) => search(i, "movie"),
      },
      {
        ...PARENT,
        name: "series",
        description: "Ask for a TV show. I'll DM you as it downloads",
        build: (b) => b.addStringOption((o) => o.setName("query").setDescription("Series title").setRequired(true).setMaxLength(100)),
        execute: (i) => search(i, "tv"),
      },
      {
        ...PARENT,
        name: "collection",
        description: "Ask for a whole movie collection (e.g. all the Harry Potter films)",
        build: (b) => b.addStringOption((o) => o.setName("query").setDescription("The collection, or one of its movies").setRequired(true).setMaxLength(100)),
        execute: (i) => collectionSearch(i),
      },
    ],
    components: { seerr: pick, seerrc: pickCollection },
  };
};
