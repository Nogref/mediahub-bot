/**
 * /subtitles: fix subtitles through Bazarr, for a movie or one episode.
 *   missing      → search the subtitle sites and download the best match
 *   wrong / bad  → throw that file away (never use it again) and get another
 *   out of sync  → re-time it to the sound
 * The card shows what's on file and offers the other two fixes as buttons.
 * Same command for the AI helper (its "subtitles" tool) and on the website.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type MessageComponentInteraction,
} from "discord.js";
import { Colors, truncate } from "../core/discord.js";
import { log } from "../core/logger.js";
import type { ModuleFactory } from "../core/module.js";
import { buildAdapters } from "../redownload/arr.js";
import { Library } from "../redownload/targets.js";
import type { BazarrClient, BazarrItem, BazarrSub } from "../services/bazarr.js";
import { isAdmin } from "../core/discord.js";
import type { Json } from "../core/util.js";

type Problem = "missing" | "wrong" | "sync";

interface SubTarget {
  label: string;
  poster?: string;
  movie?: number;
  series?: number;
  episode?: number;
}

class SubError extends Error {}

const COOLDOWN_MS = 2 * 60_000;
const PROBLEMS: Record<Problem, string> = { missing: "No subtitles / missing a language", wrong: "Wrong or bad subtitles", sync: "Out of sync" };

export const subtitles: ModuleFactory = (ctx) => {
  const { services, cfg } = ctx;
  const bazarr = services.bazarr as BazarrClient | undefined;
  const adapters = buildAdapters(cfg);
  if (!bazarr || (!adapters.radarr && !adapters.sonarr)) return null;
  const library = new Library(adapters);
  const recent = new Map<string, number>();
  let langCache: { at: number; list: Array<{ name: string; code2: string; enabled?: boolean }> } | undefined;

  async function languages() {
    if (!langCache || Date.now() - langCache.at > 3_600_000) langCache = { at: Date.now(), list: await bazarr!.languages().catch(() => []) };
    return langCache.list;
  }
  async function langOf(raw: string | null | undefined): Promise<{ code: string; name: string }> {
    const list = await languages();
    const want = (raw ?? "").trim().toLowerCase();
    const hit = want
      ? (list.find((l) => l.code2 === want || l.name.toLowerCase() === want) ?? list.find((l) => l.name.toLowerCase().startsWith(want)))
      : undefined;
    if (want && !hit && !/^[a-z]{2}$/.test(want))
      throw new SubError(`I don't know the language "${raw}". Try its name in English (e.g. Spanish) or a 2-letter code (es).`);
    const code = hit?.code2 ?? (want || bazarr!.language);
    return { code, name: hit?.name ?? list.find((l) => l.code2 === code)?.name ?? code.toUpperCase() };
  }

  /** A title from the suggestions ("m:12", "s:34"), or typed (the best match). */
  async function resolve(pick: string, season?: number | null, episode?: number | null): Promise<SubTarget> {
    let value = pick.trim();
    if (!/^[ms]:\d+$/.test(value)) {
      const hit = (await library.search(value)).find((x) => /^[ms]:/.test(x.value));
      if (!hit) throw new SubError(`I can't find "${truncate(pick, 60)}" on the server. Pick it from the suggestions as you type.`);
      value = hit.value;
    }
    const [kind, idRaw] = value.split(":");
    const id = Number(idRaw);
    const posterOf = (x: Json) => ((x.images ?? []) as Json[]).find((i) => i.coverType === "poster")?.remoteUrl as string | undefined;
    if (kind === "m") {
      if (!adapters.radarr) throw new SubError("Movies aren't set up for this.");
      const m = await adapters.radarr.api.call<Json>(`/movie/${id}`);
      return { label: `${m.title}${m.year ? ` (${m.year})` : ""}`, poster: posterOf(m), movie: id };
    }
    if (!adapters.sonarr) throw new SubError("Shows aren't set up for this.");
    const s = await adapters.sonarr.api.call<Json>(`/series/${id}`);
    if (season == null || episode == null) throw new SubError(`Which episode of **${s.title}**? Give the season and episode too.`);
    const eps = await adapters.sonarr.api.call<Json[]>(`/episode`, { query: { seriesId: id } });
    const e = eps.find((x) => x.seasonNumber === season && x.episodeNumber === episode);
    if (!e) throw new SubError(`**${s.title}** has no season ${season} episode ${episode}.`);
    if (!e.hasFile) throw new SubError(`**${s.title}** S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")} isn't on Plex yet.`);
    return { label: `${s.title} S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`, poster: posterOf(s), series: id, episode: e.id };
  }

  const fetchItem = async (t: SubTarget): Promise<BazarrItem> => {
    const item = t.movie ? await bazarr!.movie(t.movie) : await bazarr!.episode(t.series!, t.episode!);
    if (!item) throw new SubError("The subtitle service doesn't know this one yet (it may still be importing). Try again in a few minutes.");
    return item;
  };
  const inLang = (item: BazarrItem, code: string) => item.subtitles.filter((s) => s.code2 === code);
  const fileOf = (subs: BazarrSub[]) => subs.find((s) => s.path);

  /** Does the fix, and says what happened. */
  async function act(t: SubTarget, problem: Problem, lang: { code: string; name: string }): Promise<string> {
    const item = await fetchItem(t);
    const have = inLang(item, lang.code);
    const file = fileOf(have);
    const fresh = async () => fileOf(inLang(await fetchItem(t), lang.code));
    const download = async (s?: BazarrSub) => bazarr!.download(t, lang.code, { forced: s?.forced, hi: s?.hi });

    if (problem === "missing" || (!have.length && problem !== "wrong")) {
      if (have.length)
        return `There are already ${lang.name} subtitles${file ? "" : " inside the video file"}. In the player, turn subtitles on and pick ${lang.name}. If they're wrong or out of sync, use the buttons below.`;
      await download();
      return (await fresh())
        ? `✅ Found ${lang.name} subtitles. In the player, turn subtitles on and pick ${lang.name} (restart the video if they don't show up).`
        : `😕 No ${lang.name} subtitles turned up on the subtitle sites. If ${lang.name} is one of the server's languages, it keeps looking by itself.`;
    }
    if (problem === "wrong") {
      if (!file) {
        // Only a track inside the video (or nothing): get a separate file to use instead.
        await download();
        return (await fresh())
          ? `✅ Got a separate set of ${lang.name} subtitles. In the player, pick the ${lang.name} subtitles that aren't the built-in ones.`
          : `😕 No other ${lang.name} subtitles turned up on the subtitle sites.`;
      }
      const h = (await bazarr!.history(t)).find((x) => x.subtitles_path === file.path && x.provider && x.subs_id);
      if (h) await bazarr!.blacklist(t, { provider: h.provider!, subs_id: h.subs_id!, language: lang.code, subtitles_path: file.path! });
      else {
        await bazarr!.remove(t, file);
        await download(file);
      }
      return (await fresh())
        ? `✅ Threw those ${lang.name} subtitles away (they won't be used again) and got a different set. Restart the video to load them.`
        : `🗑️ Threw those ${lang.name} subtitles away, but no other ${lang.name} subtitles turned up yet.`;
    }
    // Out of sync.
    if (!file)
      return `Those ${lang.name} subtitles are inside the video file, so they can't be re-timed. Tap **Wrong or bad** to get a separate set that can be.`;
    await bazarr!.sync(t, file);
    return `🔧 Re-timing the ${lang.name} subtitles to match the sound. Give it a minute, then restart the video.`;
  }

  function card(t: SubTarget, lang: { code: string; name: string }, result: string, item?: BazarrItem) {
    const onFile = item
      ? [
          ...new Map(
            item.subtitles.map((s) => [
              `${s.code2}|${Boolean(s.path)}`,
              `${s.name}${s.forced ? " (forced)" : ""}${s.hi ? " (SDH)" : ""}${s.path ? "" : " · inside the video"}`,
            ]),
          ).values(),
        ]
      : [];
    const missing = item ? item.missing_subtitles.map((s) => s.name) : [];
    const e = new EmbedBuilder()
      .setColor(/^✅|^🔧/.test(result) ? Colors.ok : /^😕|^🗑️/.test(result) ? Colors.warn : Colors.info)
      .setTitle(truncate(`💬 Subtitles · ${t.label}`, 256))
      .setDescription(
        truncate(
          [result, item ? `\n**On file:** ${onFile.join(", ") || "none"}` : "", missing.length ? `**Still missing:** ${missing.join(", ")}` : ""]
            .filter(Boolean)
            .join("\n"),
          4000,
        ),
      );
    if (t.poster && /^https:\/\//.test(t.poster)) e.setThumbnail(t.poster);
    const where = t.movie ? `m${t.movie}` : `e${t.series}.${t.episode}`;
    const b = (p: Problem, label: string, emoji: string) =>
      new ButtonBuilder().setCustomId(`subs:${p}:${lang.code}:${where}`).setLabel(label).setEmoji(emoji).setStyle(ButtonStyle.Secondary);
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      b("missing", `Find ${lang.name}`, "🔎"),
      b("wrong", "Wrong or bad", "🗑️"),
      b("sync", "Out of sync", "⏱️"),
    );
    return { content: "", embeds: [e], components: [row] };
  }

  function cooled(userId: string, key: string, admin: boolean): string | undefined {
    if (admin) return undefined;
    const last = recent.get(`${userId}|${key}`);
    if (last && Date.now() - last < COOLDOWN_MS)
      return "I just did that one. Give it a couple of minutes (subtitle sites limit how often we can ask), then try again.";
    recent.set(`${userId}|${key}`, Date.now());
    for (const [k, at] of recent) if (Date.now() - at > COOLDOWN_MS) recent.delete(k);
    return undefined;
  }

  async function run(i: ChatInputCommandInteraction | MessageComponentInteraction, t: SubTarget, problem: Problem, lang: { code: string; name: string }) {
    const where = t.movie ? `m${t.movie}` : `e${t.series}.${t.episode}`;
    const wait = cooled(i.user.id, `${where}|${problem}|${lang.code}`, isAdmin(i, cfg.adminRoleId));
    if (wait) {
      await i.editReply(card(t, lang, wait, await fetchItem(t).catch(() => undefined)));
      return;
    }
    await i.editReply({
      content: `⏳ ${problem === "sync" ? "Re-timing" : "Looking for"} ${lang.name} subtitles for **${t.label}**… (this can take a minute)`,
      embeds: [],
      components: [],
    });
    log.info(`subtitles: ${i.user.id} → ${t.label} [${problem}, ${lang.code}]`);
    let result: string;
    try {
      result = await act(t, problem, lang);
    } catch (err) {
      result = err instanceof SubError ? err.message : `⚠️ The subtitle service didn't manage that: ${truncate((err as Error).message, 200)}`;
      if (!(err instanceof SubError)) log.warn(`subtitles: ${t.label} [${problem}] failed: ${(err as Error).message}`);
    }
    await i.editReply(card(t, lang, result, await fetchItem(t).catch(() => undefined)));
  }

  async function execute(i: ChatInputCommandInteraction) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const t = await resolve(i.options.getString("title", true), i.options.getInteger("season"), i.options.getInteger("episode"));
      const lang = await langOf(i.options.getString("language"));
      await run(i, t, (i.options.getString("problem") ?? "missing") as Problem, lang);
    } catch (err) {
      await i.editReply({ content: err instanceof SubError ? `❌ ${err.message}` : `⚠️ ${truncate((err as Error).message, 300)}` });
    }
  }

  async function onButton(i: MessageComponentInteraction) {
    const [, problem, code, where] = i.customId.split(":");
    await i.deferUpdate();
    const m = /^m(\d+)$/.exec(where ?? "");
    const e = /^e(\d+)\.(\d+)$/.exec(where ?? "");
    let t: SubTarget;
    try {
      if (m) t = await resolve(`m:${m[1]}`);
      else if (e) {
        const ep = await adapters.sonarr!.api.call<Json>(`/episode/${e[2]}`);
        t = await resolve(`s:${e[1]}`, ep.seasonNumber, ep.episodeNumber);
      } else return;
      await run(i, t, problem as Problem, await langOf(code));
    } catch (err) {
      await i.editReply({ content: err instanceof SubError ? `❌ ${err.message}` : `⚠️ ${truncate((err as Error).message, 300)}`, embeds: [], components: [] });
    }
  }

  // The AI's fix_subtitles tool (admins, and /report triage): the same fixes, by ref.
  (ctx.hooks ??= {}).subtitleFix = async (job) => {
    const m = /^(movie|show|tv|series)[/:](?:tmdb[/:])?(\d+)$/i.exec(job.ref.trim());
    if (!m) throw new SubError(`"${job.ref}" isn't a ref like movie/438631 or show/1399.`);
    const tmdbId = Number(m[2]);
    let pick: string;
    if (m[1]!.toLowerCase() === "movie") {
      const movie = adapters.radarr ? (await adapters.radarr.api.call<Json[]>(`/movie`, { query: { tmdbId } }))[0] : undefined;
      if (!movie) throw new SubError("That movie isn't on the server.");
      pick = `m:${movie.id}`;
    } else {
      const show = adapters.sonarr ? (await adapters.sonarr.api.call<Json[]>(`/series`)).find((x) => x.tmdbId === tmdbId) : undefined;
      if (!show) throw new SubError("That show isn't on the server.");
      pick = `s:${show.id}`;
    }
    const t = await resolve(pick, job.season, job.episode);
    const result = await act(t, job.problem, await langOf(job.language));
    log.info(`subtitles: the AI fixed ${t.label} (${job.problem}): ${result.slice(0, 120)}`);
    return `${t.label}: ${result}`;
  };

  return {
    name: "subtitles",
    commands: [
      {
        name: "subtitles",
        description: "Fix subtitles: missing, wrong or out of sync",
        build: (b) =>
          b
            .addStringOption((o) => o.setName("title").setDescription("The movie or show").setRequired(true).setAutocomplete(true))
            .addStringOption((o) =>
              o
                .setName("problem")
                .setDescription("What's wrong")
                .setRequired(true)
                .addChoices(...(Object.entries(PROBLEMS) as Array<[Problem, string]>).map(([value, name]) => ({ name, value }))),
            )
            .addIntegerOption((o) => o.setName("season").setDescription("Shows: the season").setMinValue(0))
            .addIntegerOption((o) => o.setName("episode").setDescription("Shows: the episode").setMinValue(1))
            .addStringOption((o) => o.setName("language").setDescription(`Which language (default: ${bazarr.language})`).setAutocomplete(true)),
        execute,
        autocomplete: async (i: AutocompleteInteraction) => {
          const focused = i.options.getFocused(true);
          if (focused.name === "language") {
            const typed = String(focused.value).toLowerCase();
            const list = (await languages()).filter((l) => !typed || l.name.toLowerCase().startsWith(typed) || l.code2 === typed);
            await i.respond(
              list
                .sort((a, b) => Number(Boolean(b.enabled)) - Number(Boolean(a.enabled)))
                .slice(0, 25)
                .map((l) => ({ name: l.name, value: l.code2 })),
            );
            return;
          }
          await i.respond((await library.search(String(focused.value))).filter((x) => /^[ms]:/.test(x.value)));
        },
      },
    ],
    components: { subs: onButton },
  };
};
