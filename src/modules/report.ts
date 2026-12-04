/**
 * /report → files a Seerr issue (bad video, audio, subtitles…) for something
 * already in the library. Admins handle it in Seerr as usual; when it's marked
 * resolved the reporter gets a DM (via Seerr's webhook, or a periodic check).
 */
import { MessageFlags, type AutocompleteInteraction, type ChatInputCommandInteraction } from "discord.js";
import { dm, truncate, yearOf, sendableChannel } from "../core/discord.js";
import { log } from "../core/logger.js";
import type { ModuleFactory } from "../core/module.js";
import { dmFallbackChannel } from "../notify/announce.js";
import { IssueType, MediaStatus, type SeerrMediaType, type SeerrSearchResult } from "../services/seerr.js";
import { askHelperRow } from "../ai/pointer.js";
import { mention, pingable, isWebUser } from "../core/people.js";
import { repeat } from "../core/util.js";
import { reportTriage } from "../auto/aiJobs.js";
import { alertAdmins } from "../notify/outbox.js";
import { logChannelOf } from "../config.js";

const PROBLEMS = [
  { name: "Video (picture, quality, wrong file)", value: "video" },
  { name: "Audio (missing, out of sync, wrong language)", value: "audio" },
  { name: "Subtitles", value: "subtitles" },
  { name: "Something else", value: "other" },
] as const;

const inLibrary = (r: SeerrSearchResult) =>
  (r.mediaType === "movie" || r.mediaType === "tv") &&
  (r.mediaInfo?.status === MediaStatus.AVAILABLE || r.mediaInfo?.status === MediaStatus.PARTIALLY_AVAILABLE);

const label = (r: { title?: string; name?: string; releaseDate?: string; firstAirDate?: string }, type: SeerrMediaType) => {
  const y = yearOf(r.releaseDate ?? r.firstAirDate);
  return `${r.title ?? r.name ?? "Untitled"}${y ? ` (${y})` : ""} · ${type === "movie" ? "Movie" : "Series"}`;
};

export const report: ModuleFactory = (ctx) => {
  const { services, store, cfg, client, notifier } = ctx;
  const seerr = services.seerr;
  if (!seerr) return null;
  let stopSweep: (() => void) | undefined;

  async function tellReporter(issueId: number) {
    const r = store.closeReport(issueId);
    if (!r) return;
    const sent = await dm(client, r.discordUserId, `✅ The problem you reported with **${r.title}** has been marked fixed. Thanks for flagging it!`);
    const fallback = dmFallbackChannel(store, cfg.channels.notify);
    if (!sent && fallback && !isWebUser(r.discordUserId)) {
      // DMs closed: fall back to a mention in the announcements channel (only while announcements are on).
      const ch = await sendableChannel(client, fallback);
      if (ch) {
        await ch
          .send({
            content: `✅ ${mention(r.discordUserId)} the problem you reported with **${r.title}** has been fixed.`,
            allowedMentions: { users: pingable(r.discordUserId) },
          })
          .catch(() => undefined);
      }
    }
  }

  notifier.subscribe((ev) => {
    if (ev.type === "issue" && ev.action === "resolved") void tellReporter(ev.issueId);
  });

  async function autocomplete(i: AutocompleteInteraction) {
    const typed = i.options.getFocused().trim();
    if (typed.length < 2) {
      // Nothing typed yet: suggest what this person recently got.
      const recent = store
        .requestsForUser(i.user.id)
        .done.filter((r) => r.kind !== "album" && r.tmdbId)
        .slice(0, 10)
        .map((r) => ({
          name: truncate(`${r.title}${r.year ? ` (${r.year})` : ""} · ${r.kind === "movie" ? "Movie" : "Series"}`, 100),
          value: `${r.kind}:${r.tmdbId}`,
        }));
      await i.respond(recent);
      return;
    }
    const results = (await seerr!.search(typed)).filter(inLibrary).slice(0, 25);
    await i.respond(results.map((r) => ({ name: truncate(label(r, r.mediaType as SeerrMediaType), 100), value: `${r.mediaType}:${r.id}` })));
  }

  async function execute(i: ChatInputCommandInteraction) {
    const raw = i.options.getString("title", true).trim();
    const problem = i.options.getString("problem", true) as keyof typeof IssueType;
    const details = i.options.getString("details", true).trim();
    const season = i.options.getInteger("season") ?? undefined;
    const episode = i.options.getInteger("episode") ?? undefined;
    await i.deferReply({ flags: MessageFlags.Ephemeral });

    // Picked from autocomplete ("movie:603") or typed freely (search, first title in the library).
    let type: SeerrMediaType;
    let tmdbId: number;
    const m = raw.match(/^(movie|tv):(\d+)$/);
    if (m) {
      type = m[1] as SeerrMediaType;
      tmdbId = Number(m[2]);
    } else {
      const hit = (await seerr!.search(raw)).find(inLibrary);
      if (!hit) {
        await i.editReply({
          content: `I couldn't find **${truncate(raw, 80)}** in the library. Pick a title from the suggestions as you type.`,
          components: askHelperRow(cfg, `I wanted to report a problem with "${raw}", but /report couldn't find it in the library. Can you help?`),
        });
        return;
      }
      type = hit.mediaType as SeerrMediaType;
      tmdbId = hit.id;
    }

    const d = await seerr!.details(type, tmdbId);
    const title = label(d, type).replace(/ · (Movie|Series)$/, "");
    const mediaId = d.mediaInfo?.id;
    if (!mediaId) {
      await i.editReply(`Seerr doesn't track **${truncate(title, 80)}** as part of the library, so it can't take a report for it.`);
      return;
    }
    if (type === "movie" && (season || episode)) {
      await i.editReply("Season and episode only apply to series. Leave them empty for movies.");
      return;
    }

    const userId = await seerr!.userIdForDiscord(i.user.id);
    const where = season ? ` (S${season}${episode ? `E${episode}` : ""})` : "";
    const message = userId ? details : `${details}\n\n(reported from Discord by ${i.user.username})`;
    const issue = await seerr!.createIssue({ issueType: IssueType[problem], message, mediaId, problemSeason: season, problemEpisode: episode, userId });
    store.addReport({ issueId: issue.id, discordUserId: i.user.id, title, createdAt: Date.now() });

    // Admins hear about it even if Seerr's webhook isn't set up (deduped with it if it is).
    notifier.publish([
      {
        type: "alert",
        source: "Seerr",
        level: "warn",
        title: `New ${problem} issue: ${title}${where}`,
        message: `${truncate(details, 500)}\nReported by ${mention(i.user.id)}`,
        dedupeKey: `seerr:issue:${issue.id}`,
      },
    ]);

    const link = cfg.seerr?.publicUrl ? `\n${cfg.seerr.publicUrl}/issues/${issue.id}` : "";
    const selfFix =
      (problem === "video" || problem === "audio") && (type === "movie" ? cfg.radarr?.apiKey : cfg.sonarr?.apiKey)
        ? "\n-# Tip: if the file itself is broken, `/redownload start` swaps in a fresh copy without waiting for an admin."
        : "";
    const triaging = Boolean(ctx.hooks?.aiTask);
    await i.editReply(
      `📝 Reported **${truncate(title, 80)}**${where} to Seerr (issue #${issue.id}). ${triaging ? "The AI helper is taking a first look, and you'll" : "You'll"} hear from me when it's fixed.${link}${selfFix}`,
    );
    log.info(`report: ${i.user.id} opened Seerr issue #${issue.id} (${problem}) on ${title}`);
    if (triaging)
      void triage(issue.id, { title, ref: `${type === "movie" ? "movie" : "show"}/${tmdbId}`, problem, details, season, episode, userId: i.user.id });
  }

  /**
   * The AI helper's first look at a new report (AUTO_AI_FALLBACK): fixes what it can (subtitles,
   * a search) and resolves the issue, telling the reporter what it did; a bad file goes to the
   * admins to OK a replacement; anything else is left for the admins with what it found.
   */
  async function triage(
    issueId: number,
    r: { title: string; ref: string; problem: string; details: string; season?: number; episode?: number; userId: string },
  ) {
    const out = await ctx.hooks
      ?.aiTask?.({
        key: `report:${issueId}`,
        label: r.title,
        by: "a report",
        text: reportTriage({ label: r.title, ref: r.ref, problem: r.problem, details: r.details, season: r.season, episode: r.episode }),
      })
      .catch((err) => (log.warn(`report: the AI couldn't look at issue #${issueId}: ${(err as Error).message}`), undefined));
    if (!out) return;
    if (out.fixed) {
      // Tell them what was done ourselves; then resolving the issue doesn't DM them a second time.
      store.closeReport(issueId);
      await dm(client, r.userId, `🔧 About the problem you reported with **${r.title}**: ${out.summary}`);
      await seerr!.commentIssue(issueId, `Fixed by the AI helper: ${out.summary}`).catch(() => undefined);
      await seerr!.resolveIssue(issueId).catch((err) => log.warn(`report: couldn't resolve issue #${issueId}: ${(err as Error).message}`));
      log.info(`report: the AI fixed issue #${issueId} (${r.title}): ${out.summary}`);
      return;
    }
    if (!out.summary) return;
    await seerr!.commentIssue(issueId, `The AI helper looked: ${out.summary}`).catch(() => undefined);
    alertAdmins({
      level: "warn",
      title: `Report needs a look: ${r.title}`,
      text: `${mention(r.userId)} reported: "${truncate(r.details, 300)}"\n🤖 The AI helper looked: ${out.summary}`,
      source: "report",
    });
    const ch = await sendableChannel(client, logChannelOf(cfg));
    await ch
      ?.send({
        content: truncate(`📝 Report #${issueId} on **${r.title}** needs a look. 🤖 The AI helper looked: ${out.summary}`, 2000),
        allowedMentions: { parse: [] },
      })
      .catch(() => undefined);
  }

  /** Catches resolutions when Seerr's webhook isn't configured. */
  async function sweep() {
    for (const r of store.openReports()) {
      try {
        const issue = await seerr!.getIssue(r.issueId);
        if (issue.status === 2) await tellReporter(r.issueId);
      } catch (err) {
        log.debug(`report: couldn't check issue #${r.issueId}: ${(err as Error).message}`);
      }
    }
  }

  return {
    name: "report",
    commands: [
      {
        name: "report",
        description: "Tell the admins about a problem with something on Plex",
        build: (b) =>
          b
            .addStringOption((o) => o.setName("title").setDescription("Movie or series (start typing)").setRequired(true).setAutocomplete(true))
            .addStringOption((o) =>
              o
                .setName("problem")
                .setDescription("What's wrong")
                .setRequired(true)
                .addChoices(...PROBLEMS.map((p) => ({ name: p.name, value: p.value }))),
            )
            .addStringOption((o) =>
              o.setName("details").setDescription("Describe it, e.g. 'audio is in French from 20:00'").setRequired(true).setMaxLength(500),
            )
            .addIntegerOption((o) => o.setName("season").setDescription("Series only: season number").setMinValue(0).setMaxValue(200))
            .addIntegerOption((o) => o.setName("episode").setDescription("Series only: episode number").setMinValue(1).setMaxValue(2000)),
        execute,
        autocomplete,
      },
    ],
    startCore: () => {
      const every = Math.max(10, cfg.notify.reconcileMinutes || 10) * 60_000;
      stopSweep = repeat("report: checking Seerr issues", every, sweep);
    },
    stop: () => {
      stopSweep?.();
    },
  };
};
