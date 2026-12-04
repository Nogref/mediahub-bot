/**
 * AI helper: members ask in plain words and your Open WebUI model answers,
 * using its MCP tools. Every slash command keeps working as before; this is
 * for people who don't know (or don't want) the commands.
 *
 *   /ask question:…      private answer only they see; follow-ups with /ask continue it
 *   DM the bot           a private conversation
 *   @mention the bot     moves into a private thread (just them + admins)
 *
 * A conversation is forgotten after AI_IDLE_MINUTES of quiet; its thread is
 * archived. Members get the safe MCP tool copies (AI_MEMBER_TOOL_IDS), admins
 * the full ones. Requests the AI makes in Seerr get the usual DM tracker, and
 * a tracker that's stuck for a day lets the AI try a fix before admins hear.
 */
import {
  ChannelType,
  Events,
  MessageFlags,
  PermissionFlagsBits,
  ThreadAutoArchiveDuration,
  type ChatInputCommandInteraction,
  type GuildMember,
  type Message,
  type MessageComponentInteraction,
  type RepliableInteraction,
  type SendableChannels,
  type TextChannel,
  type ThreadChannel,
} from "discord.js";
import { type Config, logChannelOf } from "../config.js";
import { DiscordCodes, discordErrorCode, sendableChannel, truncate } from "../core/discord.js";
import { log } from "../core/logger.js";
import type { BotModule, ModuleFactory } from "../core/module.js";
import type { HelpLine } from "../core/registry.js";
import { RedownloadStore } from "../redownload/store.js";
import { requestLabel } from "../requests/render.js";
import { OpenWebUIClient, type TurnResult } from "../services/openwebui.js";
import { AiHelper, BOT_TOOLS_ID, type Conversation, type Outlet } from "../ai/helper.js";
import { BotTools, botToolsKey } from "../ai/botTools.js";
import { arrTools } from "../ai/arrTools.js";
import { textOf, toolFailure } from "../ai/tools.js";
import { playbackTools } from "../ai/playback.js";
import { LibraryIndex } from "../ai/library.js";
import { WebLinks } from "../ai/webLinks.js";
import { WebCards } from "../ai/webCards.js";
import { RQ_FINAL, RequestTrackerStore } from "../requests/store.js";
import { trackerPayload } from "../requests/render.js";
import { webAccountCommands } from "./webAccounts.js";
import { WEB_PREFIX, isWebUser, mention, setWebNames } from "../core/people.js";
import { buildAdapters } from "../redownload/arr.js";
import type { Registry } from "../core/registry.js";
import type { Payload, PostHandle } from "../ai/virtual.js";
import { askPrompts } from "../ai/pointer.js";
import type { Reply } from "../ai/format.js";
import { fixQueueText, parseFix, type Asker } from "../ai/prompt.js";
import { fixTools } from "../ai/fixTools.js";
import { websiteGuild } from "../ai/webMember.js";
import { getOutbox } from "../notify/outbox.js";
import { repeat } from "../core/util.js";

const SWEEP_MS = 60_000;
const NO_PINGS = { parse: [] as const };

/** Admin check for a fetched guild member (messages and DMs have no interaction to ask). */
export function memberIsAdmin(member: GuildMember | null | undefined, cfg: Config): boolean {
  if (!member?.id) return false;
  if (member.guild?.ownerId && member.guild.ownerId === member.id) return true;
  if (cfg.adminRoleId) return member.roles?.cache?.has(cfg.adminRoleId) ?? false;
  return member.permissions?.has?.(PermissionFlagsBits.Administrator) ?? false;
}

/** The text of a message, without the bot's own @mention. */
export function stripMention(content: string, botId: string): string {
  return content
    .replace(new RegExp(`<@!?${botId}>`, "g"), "")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .trim();
}

/** Answers in a DM or thread: a "Thinking…" note, then the answer as new messages (so phones buzz). */
function channelOutlet(channel: SendableChannels, ping?: string): Outlet {
  let status: Message | undefined;
  let typing: NodeJS.Timeout | undefined;
  return {
    async progress(text) {
      if ("sendTyping" in channel) {
        void channel.sendTyping().catch(() => undefined);
        typing ??= setInterval(() => void channel.sendTyping().catch(() => undefined), 8000);
      }
      if (status) await status.edit({ content: text }).catch(() => undefined);
      else status = await channel.send({ content: text, allowedMentions: NO_PINGS }).catch(() => undefined);
    },
    async post(p: Payload): Promise<PostHandle> {
      const m = await channel.send(p as never);
      return { id: m.id, edit: async (e) => void (await m.edit(e as never)), delete: async () => void (await m.delete()) };
    },
    async reply(replies) {
      if (typing) clearInterval(typing);
      await status?.delete().catch(() => undefined);
      for (const [k, r] of replies.entries()) {
        const content = k === 0 && ping ? `${mention(ping)} ${r.content}` : r.content;
        await channel
          .send({ content, components: r.components ?? [], allowedMentions: k === 0 && ping ? { users: [ping] } : NO_PINGS })
          .catch((err) => log.warn(`ai: couldn't post an answer: ${(err as Error).message}`));
      }
    },
  };
}

/**
 * Answers to an interaction, only visible to them. "reply" edits the deferred
 * reply (/ask); "followup" leaves the message with the buttons alone and
 * answers underneath it.
 */
function interactionOutlet(i: RepliableInteraction | MessageComponentInteraction, mode: "reply" | "followup"): Outlet {
  // The "slot" is the deferred reply (or our first follow-up): it shows "Thinking…" until a
  // command's card takes it over; everything after that is a new message underneath.
  let slotId: string | undefined;
  let slotTaken = false;
  let posted = false;
  const slot = async (payload: Payload) => {
    if (mode === "reply") return void (await i.editReply(payload as never));
    if (slotId) return void (await i.webhook.editMessage(slotId, payload as never));
    slotId = (await i.followUp({ ...(payload as object), flags: MessageFlags.Ephemeral } as never)).id;
  };
  const follow = async (payload: Payload) => (await i.followUp({ ...(payload as object), flags: MessageFlags.Ephemeral } as never)).id;
  const asPayload = (r: Reply): Payload => ({ content: r.content, components: r.components ?? [], embeds: [], allowedMentions: NO_PINGS });
  return {
    progress: async (text) => {
      if (!slotTaken) await slot({ content: text, components: [], embeds: [] }).catch(() => undefined);
    },
    async post(p) {
      posted = true;
      if (!slotTaken) {
        slotTaken = true;
        await slot({ content: "", embeds: [], components: [], ...p });
        return { id: slotId ?? "@original", edit: (e) => slot(e) };
      }
      const id = await follow(p);
      return { id, edit: async (e) => void (await i.webhook.editMessage(id, e as never)) };
    },
    async reply(replies) {
      const [first, ...rest] = replies;
      // After a command's card, the answer goes underneath it rather than replacing it.
      if (posted) await follow(asPayload(first!)).catch((err) => log.warn(`ai: couldn't post an answer: ${(err as Error).message}`));
      else await slot(asPayload(first!)).catch((err) => log.warn(`ai: couldn't post an answer: ${(err as Error).message}`));
      for (const r of rest) await follow(asPayload(r)).catch(() => undefined);
    },
  };
}

export function aiHelperModule(getHelp: () => HelpLine[], getRegistry: () => Registry | undefined = () => undefined): ModuleFactory {
  return (ctx) => {
    const { cfg, store, client, services, bus } = ctx;
    if (!cfg.ai) return null;
    const ai = cfg.ai;
    const owui = services.openwebui ?? new OpenWebUIClient(ai);
    const rstore = new RedownloadStore(store);
    // Without Discord, website people still run the bot's commands, in a stand-in server.
    const standIn = cfg.discordToken ? undefined : websiteGuild(cfg.guildId, cfg.serverName ?? "MediaHub");
    const guild = () => client.guilds.cache.get(cfg.guildId) ?? standIn;
    const hinted = new Set<string>();
    let stopSweeper: (() => void) | undefined;
    let canReadThreads = true;
    let modelTools: string[] = [];
    let modelToolsAt = 0;

    const helper = new AiHelper({
      cfg: cfg as Config & { ai: typeof ai },
      store,
      owui,
      help: getHelp,
      serverName: () => cfg.serverName ?? guild()?.name ?? "our server",
      modelTools: () => modelTools,
      onTurn: (c, r, started) => void followRequests(c, r, started).catch((err) => log.debug(`ai: couldn't check for new requests: ${(err as Error).message}`)),
    });
    const toolsKey = botToolsKey(store, ai.botToolsKey);
    const adapters = buildAdapters(cfg);
    const library = services.plex ? new LibraryIndex(services.plex) : undefined;
    const links = new WebLinks(store, cfg.discordToken ? "linked" : "everyone");
    // Email addresses and names for email / push: website people's own, and linked members'.
    getOutbox()?.setContacts((id) => {
      if (isWebUser(id)) {
        const p = links.person(id.slice(WEB_PREFIX.length));
        return p && { name: p.name, email: p.email };
      }
      const linked = links
        .forDiscord(id)
        .map((l) => links.person(l.owuiId))
        .find((p) => p?.email);
      const name = guild()?.members.cache.get(id)?.displayName;
      return { name, email: linked?.email };
    });
    // Website people are named in Discord messages (admin logs and the like) instead of @mentioned.
    setWebNames((id) => links.person(id.slice(WEB_PREFIX.length))?.name);
    const extra = [
      ...arrTools({
        seerr: services.seerr,
        library,
        plex: services.plex,
        radarr: adapters.radarr?.api,
        sonarr: adapters.sonarr?.api,
        store,
        name: async (id) =>
          isWebUser(id)
            ? (links.person(id.slice(WEB_PREFIX.length))?.name ?? "a website user")
            : ((
                await guild()
                  ?.members.fetch(id)
                  .catch(() => null)
              )?.displayName ?? "a member"),
      }),
      // "Why is it buffering?": their stream, from Tautulli (or Plex itself).
      ...playbackTools({
        tautulli: services.tautulli,
        plex: services.plex,
        who: async (id) => {
          if (isWebUser(id)) {
            const p = links.person(id.slice(WEB_PREFIX.length));
            return { name: p?.name, email: p?.email };
          }
          const member = await guild()
            ?.members.fetch(id)
            .catch(() => null);
          return { plexUsername: rstore.link(id)?.plexUsername, name: member?.displayName };
        },
      }),
      // Subtitles and "ask to replace this file", when those modules are running (they set the hooks first).
      ...fixTools(ctx.hooks).filter((t) => (t.name === "fix_subtitles" ? ctx.hooks.subtitleFix : ctx.hooks.flagBadFile)),
    ];
    // (made before the tools, which name people)
    // What commands show on the website: saved cards; a request's tracker card is drawn from the tracker itself.
    const tstore = new RequestTrackerStore(store);
    const cards = new WebCards({
      store,
      tracker: (id) => {
        const r = store.requestById(id);
        const t = tstore.get(id);
        return r && t ? { payload: trackerPayload(r, t) as never, state: t.state, final: RQ_FINAL.includes(t.state) } : undefined;
      },
      names: (text) =>
        text
          .replace(/<@!?(\d+)>/g, (_m, id: string) => {
            const mem = guild()?.members.cache.get(id);
            return mem ? `@${mem.displayName}` : id === client.user?.id ? `@${client.user.username}` : "@member";
          })
          .replace(/<@&(\d+)>/g, (_m, id: string) => `@${guild()?.roles.cache.get(id)?.name ?? "role"}`)
          .replace(/<#(\d+)>/g, (_m, id: string) => {
            const ch = guild()?.channels.cache.get(id) as { name?: string } | undefined;
            return `#${ch?.name ?? "channel"}`;
          }),
    });
    const botTools = new BotTools({
      client,
      guild,
      registry: getRegistry,
      helper,
      access: ctx.access,
      key: toolsKey,
      extra,
      links,
      cards,
      refreshTracker: (id) => ctx.hooks.refreshTracker?.(id),
      owui,
      adminRoleId: cfg.adminRoleId,
    });

    async function whoIs(userId: string): Promise<{ member: GuildMember | null; asker: Asker }> {
      const g = guild() ?? (await client.guilds.fetch(cfg.guildId).catch(() => undefined));
      const member = g ? await g.members.fetch(userId).catch(() => null) : null;
      const user = member?.user ?? (await client.users.fetch(userId).catch(() => null));
      return {
        member,
        asker: {
          id: userId,
          name: member?.displayName ?? user?.globalName ?? user?.username ?? "someone",
          isAdmin: memberIsAdmin(member, cfg),
          plexUsername: rstore.link(userId)?.plexUsername,
          seerrUserId: await services.seerr?.userIdForDiscord(userId).catch(() => undefined),
        },
      };
    }

    function limitNote(userId: string, admin: boolean): string | undefined {
      const wait = helper.limited(userId, admin);
      return wait
        ? `🙏 You've asked me a lot this hour. Try again in ${wait} minute${wait === 1 ? "" : "s"}, or use the commands meanwhile (\`/help\`).`
        : undefined;
    }

    // ---- requests the AI made → trackers ------------------------------------

    /**
     * Seerr requests made during this turn, matched by the IDs the tools
     * handled, get the usual live tracker for the person who asked.
     */
    async function followRequests(c: Conversation, r: TurnResult, started: number) {
      const seerr = services.seerr;
      if (!seerr || c.where === "fix") return;
      // Only the request tools' own arguments and results: search results list lots of IDs.
      const made = r.calls.filter((x) => x.status === "completed" && /request/i.test(x.name) && !x.name.startsWith(`${BOT_TOOLS_ID}_`));
      if (!made.length) return;
      const numbers = new Set(
        (
          made
            .map((x) => `${x.args} ${x.output ?? ""}`)
            .join(" ")
            .match(/\d+/g) ?? []
        ).map(Number),
      );
      for (const req of await seerr.recentRequests(20)) {
        const created = req.createdAt ? Date.parse(req.createdAt) : 0;
        if (created < started - 120_000) continue;
        if (!numbers.has(req.id) && !(req.media?.tmdbId && numbers.has(req.media.tmdbId))) continue;
        bus.emit("ai-request-made", { request: req, discordUserId: c.ownerId });
      }
    }

    // ---- stuck trackers → let the AI try a fix ------------------------------

    ctx.hooks.stallFixer = ai.stallFixes
      ? async (r, t) => {
          await refreshModelTools().catch(() => undefined);
          const days = Math.max(1, Math.round((Date.now() - r.createdAt) / 86_400_000));
          const missing =
            r.kind === "tv" && t.seasons?.length
              ? t.seasons
                  .filter((s) => s.aired > s.onPlex)
                  .map((s) => `season ${s.season}: ${s.aired - s.onPlex} episode(s) missing`)
                  .join(", ")
              : undefined;
          const { asker } = await whoIs(r.discordUserId);
          const logChannelId = logChannelOf(cfg);
          return helper.fix(
            {
              label: requestLabel(r),
              kind: r.kind,
              tmdbId: r.tmdbId,
              tvdbId: r.tvdbId,
              seerrRequestId: r.seerrRequestId,
              ref: ai.botToolsUrl && r.tmdbId && r.kind !== "album" ? `${r.kind === "movie" ? "movie" : "show"}/${r.tmdbId}` : undefined,
              state: t.state === "downloading" ? "downloading" : "searching",
              progress: t.progress,
              queueStatus: t.queueStatus,
              missing,
              days,
            },
            { requestId: r.id, userId: r.discordUserId, name: asker.name, logChannelId },
            async (_conv, replies) => {
              const ch = await sendableChannel(client, logChannelId);
              if (!ch) return;
              await channelOutlet(ch).reply([{ content: `🔧 Trying to unstick **${requestLabel(r)}** for ${mention(r.discordUserId)}:` }, ...replies]);
            },
          );
        }
      : undefined;

    // ---- the queue doctor's downloads it has no rule for → the AI's turn ------------

    ctx.hooks.queueFixer =
      ai.stallFixes && cfg.auto.aiFallback
        ? async (q) => {
            await refreshModelTools().catch(() => undefined);
            const logChannelId = logChannelOf(cfg);
            return helper.fix(
              { label: q.label, text: fixQueueText(q, Boolean(ai.botToolsUrl)) },
              { key: `fixq:${q.app}:${q.release}`.slice(0, 200), userId: client.user?.id ?? "bot", name: "the queue doctor", logChannelId },
              async (_conv, replies) => {
                const ch = await sendableChannel(client, logChannelId);
                if (!ch) return;
                await channelOutlet(ch).reply([{ content: `🔧 The queue doctor asked me about **${q.label}**:` }, ...replies]);
              },
            );
          }
        : undefined;

    // Other jobs from the automations and /report: same engine, their own instructions.
    ctx.hooks.aiTask =
      ai.stallFixes && cfg.auto.aiFallback
        ? async (job) => {
            await refreshModelTools().catch(() => undefined);
            const logChannelId = logChannelOf(cfg);
            log.info(`ai: ${job.by} asked me about ${job.label}`);
            return helper.fix(
              { label: job.label, text: job.text },
              { key: job.key.slice(0, 200), userId: client.user?.id ?? "bot", name: job.by, logChannelId },
              async (_conv, replies) => {
                const ch = await sendableChannel(client, logChannelId);
                if (!ch) return;
                await channelOutlet(ch).reply([{ content: `🔧 ${job.by[0]!.toUpperCase()}${job.by.slice(1)} asked me about **${job.label}**:` }, ...replies]);
              },
            );
          }
        : undefined;

    // ---- conversations ------------------------------------------------------

    async function converse(key: string, where: Conversation["where"], userId: string, text: string, out: Outlet, channelId?: string) {
      await refreshModelTools().catch(() => undefined);
      const { member, asker } = await whoIs(userId);
      if (!member) {
        await out.reply([{ content: "I only help members of our Discord server." }]);
        return;
      }
      const limited = limitNote(userId, asker.isAdmin);
      if (limited) return void (await out.reply([{ content: limited }]));
      const c = helper.open(key, { where, ownerId: userId, ownerName: asker.name, admin: asker.isAdmin, channelId });
      await helper.ask(c, text, out, asker);
    }

    async function onAsk(i: ChatInputCommandInteraction) {
      const text = i.options.getString("question", true).trim();
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      await converse(`ask:${i.user.id}`, "ask", i.user.id, text, interactionOutlet(i, "reply"));
    }

    async function onDM(msg: Message, text: string) {
      if (!text)
        return void (await msg
          .reply({
            content: '👋 Hi! Ask me anything about the server in plain words, like "can you add Dune?" or "why is my show not here yet?"',
            allowedMentions: NO_PINGS,
          })
          .catch(() => undefined));
      await converse(`dm:${msg.author.id}`, "dm", msg.author.id, text, channelOutlet(msg.channel as SendableChannels), msg.channelId);
    }

    async function onThreadMessage(msg: Message, ownerId: string, text: string) {
      if (msg.author.id !== ownerId) return; // admins can talk to the member without waking the AI
      if (!text) {
        if (!canReadThreads && !hinted.has(msg.channelId)) {
          hinted.add(msg.channelId);
          await msg.reply({ content: `Start your message with <@${client.user!.id}> so I can read it.`, allowedMentions: NO_PINGS }).catch(() => undefined);
        }
        return;
      }
      await converse(`thread:${msg.channelId}`, "thread", ownerId, text, channelOutlet(msg.channel as SendableChannels, ownerId), msg.channelId);
    }

    /** An @mention in a channel: move it into a private thread. */
    async function onMention(msg: Message, text: string) {
      const { member, asker } = await whoIs(msg.author.id);
      if (!member) return;
      const ask = text || "Hi!";
      const base = msg.channel.isThread() ? msg.channel.parent : msg.channel;
      let thread: ThreadChannel | undefined;
      if (base?.type === ChannelType.GuildText) {
        try {
          thread = await (base as TextChannel).threads.create({
            name: truncate(`💬 ${asker.name}: ${ask.replace(/\s+/g, " ")}`, 95),
            type: ChannelType.PrivateThread,
            invitable: false,
            autoArchiveDuration: ThreadAutoArchiveDuration.OneHour,
            reason: `AI helper conversation for ${asker.name}`,
          });
          await thread.members.add(msg.author.id);
        } catch (err) {
          log.warn(
            `ai: couldn't open a private thread in #${base.name} (needs Create Private Threads and Send Messages in Threads): ${(err as Error).message}`,
          );
          await thread?.delete().catch(() => undefined);
          thread = undefined;
        }
      }
      if (!thread) {
        // No thread possible here: carry on in DMs.
        try {
          const dmc = await msg.author.createDM();
          await dmc.send({ content: `💬 You asked in <#${msg.channelId}>:\n>>> ${ask}`, allowedMentions: NO_PINGS });
          await msg.react("📬").catch(() => undefined);
          await converse(`dm:${msg.author.id}`, "dm", msg.author.id, ask, channelOutlet(dmc), dmc.id);
        } catch {
          await msg.reply({ content: "I couldn't open a private chat with you here. Try `/ask`, or DM me.", allowedMentions: NO_PINGS }).catch(() => undefined);
        }
        return;
      }
      helper.addThread(thread.id, msg.author.id);
      await thread.send({ content: `💬 **${asker.name}** asked:\n>>> ${ask}`, allowedMentions: NO_PINGS });
      // Move it: the question shouldn't sit in the open channel.
      await msg.delete().catch((err) => {
        if (discordErrorCode(err) !== DiscordCodes.UnknownMessage)
          log.info(`ai: couldn't remove the original message (needs Manage Messages there): ${(err as Error).message}`);
      });
      await converse(`thread:${thread.id}`, "thread", msg.author.id, ask, channelOutlet(thread as SendableChannels, msg.author.id), thread.id);
    }

    async function onMessage(msg: Message) {
      if (msg.author.bot || msg.webhookId || msg.system) return;
      const me = client.user;
      if (!me) return;
      const text = stripMention(msg.content ?? "", me.id);
      if (!msg.guildId) {
        if (msg.channel.type === ChannelType.DM) await onDM(msg, text);
        return;
      }
      if (msg.guildId !== cfg.guildId) return;
      const owner = msg.channel.isThread() ? helper.threads()[msg.channelId] : undefined;
      if (owner) return onThreadMessage(msg, owner.ownerId, text);
      if (msg.mentions.has(me, { ignoreEveryone: true, ignoreRoles: true, ignoreRepliedUser: true })) await onMention(msg, text);
    }

    // ---- buttons --------------------------------------------------------------

    async function onButton(i: MessageComponentInteraction) {
      const [, action, id] = i.customId.split(":");
      if (action === "ask") {
        const prompt = askPrompts.get(id ?? "");
        if (!prompt) return void (await i.reply({ content: "This button has expired. Try `/ask` instead.", flags: MessageFlags.Ephemeral }));
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        return converse(`ask:${i.user.id}`, "ask", i.user.id, prompt, interactionOutlet(i, "reply"));
      }
      const c = helper.byId(id ?? "");
      if (!c) return void (await i.reply({ content: "That conversation has ended. Ask me again to start a new one.", flags: MessageFlags.Ephemeral }));
      // In a server the interaction says who's an admin; in DMs, look them up.
      const admin = i.inGuild()
        ? ctx.access.isAdmin(i)
        : memberIsAdmin(
            await guild()
              ?.members.fetch(i.user.id)
              .catch(() => null),
            cfg,
          );
      const allowed = c.where === "fix" ? admin : i.user.id === c.ownerId || admin;
      if (!allowed)
        return void (await i.reply({
          content: c.where === "fix" ? "Only admins can decide this." : "That's someone else's conversation.",
          flags: MessageFlags.Ephemeral,
        }));

      const ephemeral = i.message.flags.has(MessageFlags.Ephemeral);
      const said = action === "yes" ? "Yes, go ahead." : action === "no" ? "No, don't." : action === "approve" ? "✅ Go ahead" : "✖️ Don't";
      // Keep their question visible, drop the buttons, and note the choice.
      const who = i.user.id === c.ownerId ? "You" : ((i.member as GuildMember | null)?.displayName ?? i.user.globalName ?? i.user.username ?? "An admin");
      await i.update({ content: `${i.message.content}\n-# ${who} chose: ${said}`, components: [] });
      const out =
        ephemeral || !i.channel?.isSendable()
          ? interactionOutlet(i, "followup")
          : channelOutlet(i.channel as SendableChannels, c.where === "thread" ? c.ownerId : undefined);

      if (action === "yes" || action === "no") return helper.ask(c, said, out);
      const r = await helper.resolve(c, action === "approve", out);
      if (c.where === "fix" && r?.done && c.requestId) await afterFixApproval(c, r);
    }

    /** An admin approved (or refused) what the fixer wanted to do: tell the member if it worked. */
    async function afterFixApproval(c: Conversation, r: TurnResult) {
      const fix = parseFix(r.text);
      const req = store.requestById(c.requestId!);
      if (!fix.fixed || !req) return;
      bus.emit("ai-fixed", { requestId: req.id, summary: fix.summary });
    }

    // ---- housekeeping ---------------------------------------------------------

    /** Reads the model's attached tools (at most every 10 minutes), so changes in Open WebUI show up. */
    async function refreshModelTools(force = false) {
      if (!force && Date.now() - modelToolsAt < 10 * 60_000) return;
      const first = modelToolsAt === 0;
      const next = await owui.modelTools();
      modelToolsAt = Date.now();
      if (!first && next.join(",") !== modelTools.join(",")) log.info(`ai: ${ai.model}'s tools in Open WebUI changed: ${next.join(", ") || "none"}`);
      modelTools = next;
    }

    async function sweep() {
      void refreshModelTools().catch(() => undefined);
      for (const c of helper.expire()) {
        botTools.forget(c.id);
        if (c.where !== "thread" || !c.channelId) continue;
        const ch = await client.channels.fetch(c.channelId).catch(() => null);
        if (ch?.isThread() && !ch.archived) await ch.setArchived(true, "Conversation ended").catch(() => undefined);
      }
    }

    /** Adds (or updates) the bot's own tools in Open WebUI, then checks Open WebUI can reach them. */
    async function registerBotTools() {
      if (!ai.botToolsUrl) return;
      try {
        const what = await owui.registerToolServer({ id: BOT_TOOLS_ID, name: "MediaHub bot", url: `${ai.botToolsUrl}/mcp`, key: toolsKey });
        const check = await owui.verifyToolServer(BOT_TOOLS_ID).catch((err: Error) => err.message);
        if (check === true)
          log.info(
            `ai: the bot's commands are ${what === "unchanged" ? "" : `${what} `}in Open WebUI as "${BOT_TOOLS_ID}" and it can reach them at ${ai.botToolsUrl}/mcp`,
          );
        else
          log.warn(
            `ai: the bot's commands are ${what} in Open WebUI, but Open WebUI couldn't reach ${ai.botToolsUrl}/mcp (${check}). AI_BOT_TOOLS_URL must be the address Open WebUI uses to reach this container, e.g. http://mediahub-bot:8787.`,
          );
      } catch (err) {
        log.warn(
          `ai: couldn't add the bot's commands to Open WebUI (${(err as Error).message}). The API key needs an admin account, or add it by hand: Admin Settings → Integrations → +, ` +
            `type MCP (Streamable HTTP), URL ${ai.botToolsUrl}/mcp, auth Bearer with AI_BOT_TOOLS_KEY, ID ${BOT_TOOLS_ID}, headers {"X-Chat-Id": "{{CHAT_ID}}"}.`,
        );
      }
    }

    async function checkConnection() {
      try {
        const version = await owui.version();
        const models = await owui.models();
        if (!models.includes(ai.model)) {
          log.warn(
            `ai: Open WebUI ${version ?? ""} is up, but model "${ai.model}" isn't one this API key can use. Available (${models.length}): ${models.slice(0, 60).join(", ") || "none"}. Set OPENWEBUI_MODEL to one of those (just the ID). A model made in Workspace → Models also has to be switched on, and shared with the API key's account if someone else made it.`,
          );
          return;
        }
        await refreshModelTools(true);
        const list = (t: string[]) => t.join(", ") || "none";
        const member = helper.toolsFor({ where: "dm", admin: false });
        const admin = helper.toolsFor({ where: "dm", admin: true });
        log.info(
          `ai: connected to Open WebUI ${version ?? ""}, model ${ai.model} (its own tools: ${list(modelTools)}); ` +
            `members get: ${list(member)}${ai.memberTools.length ? "" : " (the model's)"}; admins get: ${list(admin)}${ai.adminTools.length ? "" : modelTools.length ? " (the model's)" : ""}`,
        );
        await registerBotTools();
        if (!member.length)
          log.warn(
            `ai: members have no tools, so the AI can only chat. Attach tools to ${ai.model} in Open WebUI (Workspace → Models), or set AI_MEMBER_TOOL_IDS.`,
          );
        else if (!ai.memberTools.length && modelTools.length)
          log.info("ai: members use the model's own tools. To give them safer copies than admins get, set AI_MEMBER_TOOL_IDS.");
      } catch (err) {
        log.warn(`ai: couldn't reach Open WebUI at ${ai.url}: ${(err as Error).message}. The helper will say it's offline until it can.`);
      }
    }

    // ---- buttons on the website's look-up cards ("aiw:…") ------------------------------

    /** Tool messages are written for the model: the first sentence, without app names or tool calls. */
    const forPeople = (text: string) =>
      (text.split(/(?<=[.!?])\s/)[0] ?? text)
        .replace(/\b(Radarr|Sonarr|Seerr)\b/g, "the server")
        .replace(/:?\s*\b[a-z_]+ \{[^}]*\}.*$/, ".")
        .replace(/\.\.$/, ".");

    async function onCardButton(i: MessageComponentInteraction) {
      const [, action, kind, a, b] = i.customId.split(":");
      const tool = (name: string) => extra.find((t) => t.name === name);
      const admin = memberIsAdmin(i.member as GuildMember | null, cfg);
      const run = async (name: string, args: Record<string, unknown>) =>
        tool(name)!.run(args, { admin, convId: `tap:${i.user.id}`, userId: i.user.id, web: true });
      const note = (content: string) => i.reply({ content, allowedMentions: { parse: [] } });
      try {
        if (action === "status" || action === "find") {
          const name = action === "status" ? "title_status" : "find_title";
          const args = action === "status" ? { ref: `${kind}/${a}` } : { query: i.customId.split(":").slice(2).join(":") };
          const out = await run(name, args);
          if (typeof out === "string" || !out.card) return void (await note(forPeople(out as string)));
          // A new card under the one they tapped; a title that's downloading stays live.
          const shown = (await i.reply({ ...out.card, allowedMentions: { parse: [] } } as never)) as { id?: string } | undefined;
          if (out.live && shown?.id) cards.setLive(shown.id, { tool: name, args, poll: out.live.poll });
          return;
        }
        if (action === "watch") {
          // Same question, new picks, in place of the old ones.
          let q: Record<string, unknown> = {};
          try {
            q = JSON.parse(Buffer.from(kind ?? "", "base64url").toString("utf8"));
          } catch {}
          const shown = ((i.message?.embeds ?? []) as Array<{ title?: string | null }>).map((e) => String(e.title ?? "").replace(/^\S+\s/, "")).filter(Boolean);
          const out = await run("what_to_watch", { type: q.t, mood: q.m, genre: q.g, max_minutes: q.x, like: q.l, exclude: shown });
          if (typeof out === "string" || !out.card) return void (await note(forPeople(out as string)));
          return void (await i.update({ ...out.card, allowedMentions: { parse: [] } } as never));
        }
        if (action === "search") {
          await run("search_again", { ref: `${kind}/${a}`, ...(b !== undefined ? { season: Number(b) } : {}) });
          return void (await note("🔎 Searching for a copy now. It takes a minute or two: tap **Details** again (or ask me) to see if one turned up."));
        }
        if (action === "retry") {
          await run("retry_download", { ref: `${kind}/${a}`, queue_id: Number(b) });
          return void (await note("🔁 Dropped that copy, blocked it, and started looking for another."));
        }
      } catch (err) {
        return void (await note(`⚠️ ${forPeople(toolFailure(err))}`));
      }
      await note(textOf("That button doesn't do anything any more."));
    }

    client.on(Events.MessageCreate, (m) => void onMessage(m).catch((err) => log.warn(`ai: message handling failed: ${(err as Error).message}`)));

    const mod: BotModule & { sweep: typeof sweep; helper: AiHelper; botTools: BotTools } = {
      // exposed for tests
      sweep,
      helper,
      botTools,
      name: "ai-helper",
      routes: ai.botToolsUrl ? (router) => botTools.routes(router) : undefined,
      commands: [
        {
          name: "ask",
          description: "Ask me anything in plain words: requests, problems, how things work",
          build: (b) =>
            b.addStringOption((o) =>
              o.setName("question").setDescription('e.g. "can you add Dune?" or "why is my show not here yet?"').setRequired(true).setMaxLength(1500),
            ),
          execute: onAsk,
        },
      ],
      components: { ai: onButton, aiw: onCardButton },
      // Website accounts only matter once the bot's tools are on the website.
      subcommands: ai.botToolsUrl ? webAccountCommands({ owui, links }) : undefined,
      // The website, the tools and the Plex index don't need Discord.
      startCore: () => {
        void checkConnection();
        stopSweeper = repeat("ai: tidying old conversations", SWEEP_MS, sweep);
        const gone = cards.prune();
        if (gone) log.info(`ai: cleared ${gone} old website card(s)`);
        // Read the Plex library once up front, so the first "do we have…?" is quick.
        if (library) {
          const t0 = Date.now();
          void library
            .refresh(true)
            .then(() => log.info(`ai: indexed Plex for the helper: ${library.summary()} (${Math.round((Date.now() - t0) / 100) / 10}s)`))
            .catch((err) => log.warn(`ai: couldn't read the Plex library yet: ${(err as Error).message}. The helper will try again when asked.`));
        }
      },
      start: () => {
        canReadThreads = ctx.client.options.intents.has("MessageContent");
        if (!canReadThreads)
          log.warn(
            "ai: the Message Content intent is off, so in private threads members need to @mention the bot on each message. Turn it on in the Discord Developer Portal → Bot → Privileged Gateway Intents.",
          );
      },
      stop: () => {
        stopSweeper?.();
      },
    };
    return mod;
  };
}
