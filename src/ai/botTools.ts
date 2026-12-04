/**
 * The bot's own commands as tools for the AI (a small MCP server at /mcp on
 * the webhook port). Open WebUI calls it during a reply with the chat's ID in
 * an X-Chat-Id header; the bot finds the Discord conversation, runs the real
 * command for that person through the normal registry (same permissions,
 * limits and messages), and posts what the command shows into the
 * conversation. The model gets a plain-text description back, including the
 * buttons it can press for them.
 *
 * Tools: one per slash command the person may use (request_movie,
 * redownload_start, missing, …), plus press_button and suggest_values.
 * Not offered: /ask, /setup and /suggest (it opens a form).
 *
 * On the Open WebUI website itself (a chat that isn't a Discord conversation)
 * the person is found by the X-OpenWebUI-User-Id header: an account an admin
 * linked to a Discord member (/admin web link) gets that member's tools and
 * powers; accounts let in with /admin web access act as themselves
 * ("web:<account>", through a stand-in member); any other account gets the
 * look-up tools only. What a command shows becomes a card in the chat (an MCP
 * App: cardApp.ts draws it, webCards.ts keeps it, and taps come back through
 * resources/read so Open WebUI doesn't ask "allow this tool?" for each one).
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Router } from "express";
import type { Client, Guild, GuildMember, TextBasedChannel, User } from "discord.js";
import type { Access } from "../core/access.js";
import { log } from "../core/logger.js";
import type { CommandSpec, Registry } from "../core/registry.js";
import type { Store } from "../core/db.js";
import type { AiHelper, Conversation } from "./helper.js";
import { VirtualAutocomplete, VirtualCommand, VirtualComponent, describeShown, type Poster, type Shown, type VirtualDeps } from "./virtual.js";
import { textOf, toolFailure, type ExtraTool, type ToolOutput } from "./tools.js";
import type { WebLinks } from "./webLinks.js";
import { hasControl, type StoredCard, type WebCards } from "./webCards.js";
import { CARD_APP_MIME, CARD_CSP, CARD_URI, cardAppHtml } from "./cardApp.js";
import { websiteMember } from "./webMember.js";
import { isWebUser, WEB_PREFIX } from "../core/people.js";
import { sleep } from "../core/util.js";

/** Discord-only commands (their pings and Plex link, Discord channel setup), not offered to people who only use the website. */
const DISCORD_ONLY = /^(pings|plex|setup)( |$)/;

/** Where a tool result lists the cards it showed, for the card app. */
export const CARDS_META = "mediahub/cards";

const BLOCKED = /^(ask|suggest|setup)( |$)/;
const KEY_KV = "ai.botToolsKey";
const SETTLE_MS = 800;

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

interface CallResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

export const toolName = (key: string) => key.replace(/[ -]+/g, "_");

/** The bearer key Open WebUI uses for /mcp: AI_BOT_TOOLS_KEY, or one made up and remembered. */
export function botToolsKey(store: Store, configured?: string): string {
  if (configured) return configured;
  let k = store.kvGet<string>(KEY_KV);
  if (!k) {
    k = `mh_${randomBytes(24).toString("base64url")}`;
    store.kvSet(KEY_KV, k);
  }
  return k;
}

/** JSON Schema for a command's options, from Discord's option types. */
export function schemaFor(spec: CommandSpec): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const o of spec.options as unknown as Array<Record<string, unknown>>) {
    const type = o.type as number;
    if (type === 1 || type === 2 || type === 11) continue; // subcommands, attachments
    const notes: string[] = [String(o.description ?? "").trim()];
    const prop: Record<string, unknown> = {};
    if (type === 4) prop.type = "integer";
    else if (type === 10) prop.type = "number";
    else if (type === 5) prop.type = "boolean";
    else prop.type = "string";
    if (type === 6) notes.push("A Discord user ID.");
    if (type === 7) notes.push("A channel ID.");
    if (type === 8) notes.push("A role ID.");
    const choices = o.choices as Array<{ name: string; value: string | number }> | undefined;
    if (choices?.length) {
      prop.enum = choices.map((c) => c.value);
      notes.push(`Choices: ${choices.map((c) => `${c.value} (${c.name})`).join(", ")}.`);
    }
    if (o.autocomplete) notes.push("A plain title works; suggest_values gives exact choices.");
    if (o.min_value !== undefined) prop.minimum = o.min_value;
    if (o.max_value !== undefined) prop.maximum = o.max_value;
    if (o.max_length !== undefined) prop.maxLength = o.max_length;
    prop.description = notes
      .filter(Boolean)
      .map((n) => n.replace(/[.!?)]?$/, (m) => (m === ")" ? ")." : m || ".")))
      .join(" ");
    properties[String(o.name)] = prop;
    if (o.required) required.push(String(o.name));
  }
  return { type: "object", properties, ...(required.length ? { required } : {}) };
}

/**
 * Who a tool call is for: a Discord conversation (Conversation fits this), or
 * someone chatting on the Open WebUI website ("web").
 */
export interface Caller {
  /** Per-chat memory (buttons shown, release lists). */
  id: string;
  where: Conversation["where"] | "web";
  /** The Discord member. Empty for a website account nobody has linked. */
  ownerId: string;
  ownerName: string;
  channelId?: string;
  /** Website chats: the Open WebUI account. */
  owuiId?: string;
  /** Website: called from a chat (not Open WebUI's connection check or a card's own reads). */
  inChat?: boolean;
}

const isWeb = (c: Caller) => c.where === "web";
const NOT_LINKED =
  "This website account can only look things up for now (find_title, library_search, title_status, downloads, upcoming, recently_added). To request or fix things, an admin lets it in: /admin web link (to a Discord member) or /admin web access (Open WebUI accounts without Discord).";

export interface BotToolsDeps {
  client: Client;
  guild: () => Guild | undefined;
  registry: () => Registry | undefined;
  helper: AiHelper;
  access: Access;
  key: string;
  /** Tools that aren't slash commands (Radarr/Sonarr look-ups and fixes). */
  extra?: ExtraTool[];
  /** Website accounts linked to Discord members. */
  links?: WebLinks;
  /** What commands showed on the website. */
  cards?: WebCards;
  /** Someone is looking at a request's tracker card: check it soon. */
  refreshTracker?: (requestId: number) => void;
  /** For naming website accounts in the log. */
  owui?: { searchUsers(query: string): Promise<Array<{ id: string; name: string; email?: string }>> };
  /** ADMIN_ROLE_ID, for website admins' stand-in member. */
  adminRoleId?: string;
}

export class BotTools {
  /** Buttons shown per conversation, so the model can only press what the person can see. */
  private readonly shown = new Map<string, Map<string, Shown>>();

  constructor(private readonly d: BotToolsDeps) {}

  // ---- tools/list ------------------------------------------------------------

  /** Can this member run a command with this gate? (Same check as typing it.) */
  private allowed(member: GuildMember | null, spec: CommandSpec): boolean {
    if (!spec.gate) return true;
    if (!member) return false;
    return this.d.access.check({ member, memberPermissions: member.permissions } as never, spec.gate) === null;
  }

  private isAdmin(member: GuildMember | null): boolean {
    return Boolean(member) && this.d.access.check({ member, memberPermissions: member!.permissions } as never, "admin") === null;
  }

  private extras(admin: boolean, lookupsOnly = false, web = false): ToolDef[] {
    return (this.d.extra ?? [])
      .filter((t) => (admin || !t.adminOnly) && (!lookupsOnly || (!t.adminOnly && !t.action)))
      .map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        // On the website, Open WebUI draws look-ups that have a card with the card app.
        ...(web && t.card && this.d.cards ? { _meta: { ui: { resourceUri: CARD_URI } } } : {}),
      }));
  }

  /**
   * A website user, from what Open WebUI says about them: linked to a Discord member, let in
   * on their own (/admin web access: they act as "web:<account>"), or look-ups only.
   */
  webCaller(owuiUserId: string, chatId: string, info: { name?: string; email?: string; role?: string; groups?: string[] } = {}): Caller {
    const links = this.d.links;
    const link = links?.get(owuiUserId);
    const base = { id: `web:${chatId || owuiUserId}`, where: "web" as const, owuiId: owuiUserId, inChat: Boolean(chatId) };
    if (link) return { ...base, ownerId: link.discordId, ownerName: link.owuiName };
    if (links && info.role !== undefined)
      links.remember(owuiUserId, {
        name: info.name || "Website user",
        ...(info.email ? { email: info.email } : {}),
        role: info.role,
        groups: info.groups ?? [],
      });
    const p = links?.person(owuiUserId);
    if (p && links?.allows(p.role, p.groups)) return { ...base, ownerId: `${WEB_PREFIX}${owuiUserId}`, ownerName: p.name };
    return { ...base, ownerId: "", ownerName: p?.name ?? `website user ${owuiUserId.slice(0, 8)}` };
  }

  async list(conv?: Caller): Promise<ToolDef[]> {
    // The automatic stall fixer has no conversation to show cards in: just the look-up/fix tools.
    if (conv?.where === "fix") return this.extras(true);
    const member = conv?.ownerId ? await this.member(conv.ownerId) : null;
    // A website account nobody linked (or whose member left the server): look-ups only.
    if (conv && isWeb(conv) && !member) {
      this.unlinkedHint(conv);
      return this.extras(false, true, true);
    }
    const registry = this.d.registry();
    if (!registry) return [];
    const web = Boolean(conv && isWeb(conv));
    const webOnly = Boolean(conv && isWebUser(conv.ownerId));
    const tools: ToolDef[] = registry.specs
      .filter((s) => !BLOCKED.test(s.key) && !(webOnly && DISCORD_ONLY.test(s.key)) && this.allowed(member, s))
      .map((s) => ({
        name: toolName(s.key),
        description: web
          ? `Runs the bot's /${s.key} command for the person you're talking with (${s.description}). They see its reply as a card in the chat, with working buttons, kept up to date live. Returns what the card shows.`
          : `Runs the bot's /${s.key} command for the person you're talking with (${s.description}). They see the bot's usual reply in Discord, with its buttons. Returns what they were shown.`,
        inputSchema: schemaFor(s),
        // On the website, Open WebUI draws the result with the card app.
        ...(web && this.d.cards ? { _meta: { ui: { resourceUri: CARD_URI } } } : {}),
      }));
    tools.push(
      {
        name: "press_button",
        description:
          "Presses a button (or picks from a menu) on something the bot showed in this conversation, as the person would. Use a button id from an earlier result, e.g. to request the right search result.",
        inputSchema: {
          type: "object",
          properties: {
            button: { type: "string", description: "The button id, from an earlier result." },
            choice: { type: "string", description: "For menus only: the value to pick." },
          },
          required: ["button"],
        },
      },
      {
        name: "suggest_values",
        description:
          'The exact choices a command offers for an option as you type (like matching titles in the library), e.g. command "redownload start", option "title", text "dune".',
        inputSchema: {
          type: "object",
          properties: {
            command: { type: "string", description: 'The command, e.g. "redownload start" or "missing".' },
            option: { type: "string", description: "The option name, e.g. title." },
            text: { type: "string", description: "What to type into it." },
            others: { type: "object", description: "Other options already chosen, if the suggestions depend on them (e.g. a title for a season list)." },
          },
          required: ["command", "option", "text"],
        },
      },
      ...this.extras(this.isAdmin(member), false, web),
    );
    return tools;
  }

  // ---- tools/call --------------------------------------------------------------

  private async member(userId: string): Promise<GuildMember | null> {
    const g = this.d.guild();
    if (!g || !userId) return null;
    if (isWebUser(userId)) {
      // Someone who only uses the website: a stand-in member, while access lets them in.
      const p = this.d.links?.person(userId.slice(WEB_PREFIX.length));
      return p && this.d.links!.allows(p.role, p.groups) ? websiteMember(g, userId, { name: p.name, admin: p.role === "admin" }, this.d.adminRoleId) : null;
    }
    return g.members.fetch(userId).catch(() => null);
  }

  private spec(command: string): CommandSpec | undefined {
    const want = command.replace(/^\//, "").trim().toLowerCase();
    return this.d.registry()?.specs.find((s) => s.key === want || toolName(s.key) === toolName(want));
  }

  async call(conv: Caller | undefined, name: string, args: Record<string, unknown>): Promise<CallResult> {
    const fail = (text: string): CallResult => ({ content: [{ type: "text", text }], isError: true });
    if (!conv) return fail("The bot's tools only work in a chat it knows: a Discord conversation, or a chat on the website.");
    const web = isWeb(conv);
    const who = this.who(conv);
    const extra = this.d.extra?.find((t) => t.name === name);
    if (extra) {
      const member = conv.ownerId ? await this.member(conv.ownerId) : null;
      if (web && !member && (extra.adminOnly || extra.action)) return fail(NOT_LINKED);
      const admin = conv.where === "fix" || this.isAdmin(member);
      if (extra.adminOnly && !admin) return fail(`${name} is for admins. title_status shows what members can do next.`);
      try {
        const cards = this.d.cards;
        const out = await extra.run(args, { admin, convId: conv.id, userId: conv.ownerId, web: Boolean(web && extra.card && cards) });
        log.info(`ai: ${who} used ${name}${Object.keys(args).length ? ` ${JSON.stringify(args).slice(0, 160)}` : ""}`);
        const text = textOf(out);
        if (!web || typeof out === "string" || !out.card || !cards) return { content: [{ type: "text", text }] };
        // The person sees a card in the chat (the card app draws it from _meta).
        const c = cards.create({ conv: conv.id, owner: conv.owuiId ?? "", discordId: conv.ownerId }, out.card as never);
        if (out.live) cards.setLive(c.id, { tool: name, args, poll: out.live.poll });
        return {
          content: [
            {
              type: "text",
              text: `${text}\n(They see this as a card in the chat, with posters and buttons, so answer in a sentence or two instead of listing it all again.)`,
            },
          ],
          _meta: { [CARDS_META]: { cards: [cards.read(cards.get(c.id)!)] } },
        };
      } catch (err) {
        return fail(toolFailure(err));
      }
    }
    if (conv.where === "fix") return fail("The stall fixer can only use the look-up and fix tools.");
    const registry = this.d.registry();
    const member = conv.ownerId ? await this.member(conv.ownerId) : null;
    if (!member) return fail(web ? NOT_LINKED : "They aren't a member of the Discord server.");

    try {
      if (name === "press_button") {
        const id = String(args.button ?? "");
        const target = this.shown.get(conv.id)?.get(id) ?? (web ? this.cardTarget(this.d.cards?.findButton(conv.id, id)) : undefined);
        if (!target) return fail("That button isn't on anything shown in this conversation. Use a button id from an earlier result.");
        const choice = args.choice === undefined ? undefined : [String(args.choice)];
        log.info(`ai: ${who} (via AI) pressed ${id}`);
        // On the website, whatever pressing it shows goes under that card.
        const run = await this.press(conv, member, target, id, choice);
        if (run.error) return fail(run.error);
        const text = describeShown(run.shown);
        return {
          content: [
            {
              type: "text",
              text: web
                ? `Pressed. The card in the chat updates by itself (don't repeat it). It now shows:\n${text}`
                : text
                  ? `Shown to them in Discord:\n${text}`
                  : "Pressed.",
            },
          ],
        };
      }
      const run = this.session(conv, member);
      if (!run) return fail("The bot isn't ready to show anything right now.");
      if (name === "suggest_values") {
        const spec = this.spec(String(args.command ?? ""));
        if (!spec || BLOCKED.test(spec.key)) return fail(`There's no command "${String(args.command)}".`);
        const option = String(args.option ?? "");
        const values = { ...((args.others as Record<string, unknown>) ?? {}), [option]: String(args.text ?? "") };
        const vi = new VirtualAutocomplete(await run.deps(), spec.key, values, option);
        await registry!.handle(vi as never);
        if (!vi.choices.length) return { content: [{ type: "text", text: "No suggestions for that." }] };
        return { content: [{ type: "text", text: vi.choices.map((c) => `${c.name} → ${c.value}`).join("\n") }] };
      }
      const spec = registry?.specs.find((s) => toolName(s.key) === name);
      if (!spec || BLOCKED.test(spec.key)) return fail(`There's no bot command called ${name}.`);
      if (isWebUser(conv.ownerId) && DISCORD_ONLY.test(spec.key))
        return fail(`/${spec.key} is about Discord (their account there, or the Discord server), and they only use the website.`);
      if (!this.allowed(member, spec)) return fail(`They can't use /${spec.key} (it's for ${spec.gate === "admin" ? "admins" : "inviters"}).`);
      const users = new Map<string, User>();
      for (const o of spec.options as unknown as Array<{ name: string; type: number }>) {
        const raw = args[o.name];
        if (o.type !== 6 || raw === undefined || raw === null || raw === "") continue;
        const id = String(raw).replace(/[<@!>]/g, "");
        const u = await this.d.client.users.fetch(id).catch(() => null);
        if (u) users.set(String(raw), u);
      }
      const vi = new VirtualCommand(await run.deps(), spec.key, args, users);
      log.info(`ai: ${who} (via AI) ran /${spec.key}${Object.keys(args).length ? ` ${JSON.stringify(args).slice(0, 200)}` : ""}`);
      await registry!.handle(vi as never);
      await sleep(SETTLE_MS); // trackers and the like finish their first edit a moment later
      if (vi.neededForm) return fail(`/${spec.key} opens a form, which only they can fill in. Ask them to type it themselves.`);
      const shown = run.shown();
      const text = describeShown(shown);
      if (!web) return { content: [{ type: "text", text: text ? `Shown to them in Discord:\n${text}` : `/${spec.key} finished without showing anything.` }] };
      // The card app draws these in the chat (see cardApp.ts), from the IDs in _meta.
      const ids = shown.map((x) => x.handle.id).filter((x) => x.startsWith("c_"));
      const cards = ids
        .map((x) => this.d.cards?.get(x))
        .filter((x): x is StoredCard => Boolean(x))
        .map((c) => this.d.cards!.read(c));
      return {
        content: [
          {
            type: "text",
            text: text
              ? `Shown to them as a card in the chat, with working buttons (it updates by itself, so don't repeat it; add a short line at most). Press a button for them with press_button only if they already said which one. The card:\n${text}`
              : `/${spec.key} finished without showing anything.`,
          },
        ],
        _meta: { [CARDS_META]: { cards } },
      };
    } catch (err) {
      log.warn(`ai: bot tool ${name} failed: ${(err as Error).message}`);
      return fail(`That didn't work: ${(err as Error).message}`);
    }
  }

  private who(conv: Caller) {
    return conv.where === "fix" ? "stall fixer" : `${conv.ownerName}${isWeb(conv) && conv.ownerId ? " (website)" : ""}`;
  }

  /**
   * Everything a stand-in interaction needs for this chat: where its messages go (the
   * Discord conversation, or new cards on the website, under `parent` if given) and a
   * record of what it showed.
   */
  private session(conv: Caller, member: GuildMember, parent?: string) {
    const guild = this.d.guild();
    const web = isWeb(conv);
    const post = web ? this.webPoster(conv, parent) : this.d.helper.outletFor(conv.id)?.post;
    if (!guild || !post || (web && !this.d.cards)) return undefined;
    const shownNow = new Map<string, Shown>();
    const buttons = this.shown.get(conv.id) ?? new Map<string, Shown>();
    this.shown.set(conv.id, buttons);
    if (this.shown.size > 500) this.shown.delete(this.shown.keys().next().value!);
    const cards = this.d.cards;
    return {
      shown: () => [...shownNow.values()],
      deps: async (): Promise<VirtualDeps> => ({
        client: this.d.client,
        guild,
        member,
        user: member.user,
        channel: conv.channelId ? ((await this.d.client.channels.fetch(conv.channelId).catch(() => null)) as TextBasedChannel | null) : null,
        post,
        shown: (s) => {
          shownNow.set(s.handle.id, s);
          for (const row of s.components) for (const c of row.components ?? []) if (c.custom_id) buttons.set(String(c.custom_id), s);
        },
        web: web && cards ? { bindTracker: (cardId, requestId, header) => cards.bindTracker(cardId, requestId, header) } : undefined,
      }),
    };
  }

  /** Presses a button (or picks from a menu) on something shown, as `member`. */
  private async press(conv: Caller, member: GuildMember, target: Shown, id: string, choice?: string[]): Promise<{ shown: Shown[]; error?: string }> {
    const registry = this.d.registry();
    const run = this.session(conv, member, isWeb(conv) && target.handle.id.startsWith("c_") ? target.handle.id : undefined);
    if (!registry || !run) return { shown: [], error: "The bot isn't ready right now." };
    const vi = new VirtualComponent(await run.deps(), id, target, choice);
    await registry.handle(vi as never);
    await sleep(SETTLE_MS);
    if (vi.neededForm)
      return {
        shown: [],
        error: "That button opens a form, which only works in Discord. They can press it there (/requests and the other commands show the same things).",
      };
    return { shown: run.shown() };
  }

  /** A saved website card as something a stand-in interaction can press and edit. */
  private cardTarget(c: StoredCard | undefined): Shown | undefined {
    const cards = this.d.cards;
    if (!c || !cards || c.deleted) return undefined;
    const p = cards.payloadOf(c);
    return {
      handle: { id: c.id, edit: async (e) => void cards.edit(c.id, e), delete: async () => cards.delete(c.id) },
      content: p.content,
      embeds: p.embeds,
      components: p.components,
    };
  }

  /** Website accounts that aren't linked yet: say so in the log (once an hour each), with what to run. */
  private readonly hinted = new Map<string, number>();
  private unlinkedHint(conv: Caller) {
    const id = conv.owuiId;
    if (!id || !conv.inChat || Date.now() - (this.hinted.get(id) ?? 0) < 3_600_000) return;
    this.hinted.set(id, Date.now());
    void (async () => {
      const users = await this.d.owui?.searchUsers("").catch(() => []);
      const u = users?.find((x) => x.id === id);
      const name = u ? `${u.name}${u.email && u.email !== u.name ? ` (${u.email})` : ""}` : id;
      log.info(
        `ai: website account ${name} can only look things up (no requests or fixes). To let it in: /admin web link account:${u?.email ?? u?.name ?? id} member:@them (someone on Discord), or /admin web access (Open WebUI accounts without Discord).`,
      );
    })();
  }

  forget(convId: string) {
    this.shown.delete(convId);
  }

  /** On the website, each message a command posts becomes a saved card. */
  private webPoster(conv: Caller, parent?: string): Poster {
    const cards = this.d.cards!;
    return async (p) => {
      const c = cards.create({ conv: conv.id, owner: conv.owuiId ?? "", discordId: conv.ownerId, parent }, p);
      return { id: c.id, edit: async (e) => void cards.edit(c.id, e), delete: async () => cards.delete(c.id) };
    };
  }

  // ---- MCP over HTTP -------------------------------------------------------------

  /** POST /mcp: JSON-RPC (single or batch), answered as plain JSON. GET/DELETE: 405 (no event stream). */
  routes(router: Router) {
    const expected = Buffer.from(`Bearer ${this.d.key}`);
    const authorized = (h: string | undefined) => {
      const got = Buffer.from(h ?? "");
      return got.length === expected.length && timingSafeEqual(got, expected);
    };
    router.post("/mcp", async (req, res) => {
      if (!authorized(req.headers.authorization)) return void res.status(401).json({ error: "unauthorized" });
      let body: unknown;
      try {
        body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
      } catch {
        return void res.status(400).json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      }
      const chatId = String(req.headers["x-chat-id"] ?? "").trim();
      const owuiUser = String(req.headers["x-openwebui-user-id"] ?? "").trim();
      // A Discord conversation's chat, or else someone on the website.
      const header = (name: string) => {
        const raw = String(req.headers[name] ?? "").trim();
        try {
          return decodeURIComponent(raw); // Open WebUI percent-encodes non-ASCII
        } catch {
          return raw;
        }
      };
      const info =
        req.headers["x-openwebui-user-role"] !== undefined
          ? {
              name: header("x-openwebui-user-name"),
              email: header("x-openwebui-user-email") || undefined,
              role: header("x-openwebui-user-role"),
              groups: header("x-openwebui-user-groups")
                .split(",")
                .map((g) => g.trim())
                .filter(Boolean),
            }
          : {};
      const conv: Caller | undefined = (chatId ? this.d.helper.byChatId(chatId) : undefined) ?? (owuiUser ? this.webCaller(owuiUser, chatId, info) : undefined);
      if (!conv) log.debug(`ai: bot tools called without a chat or user${chatId ? ` (chat ${chatId})` : ""}`);
      const batch = Array.isArray(body) ? body : [body];
      const answers = (await Promise.all(batch.map((m) => this.rpc(m as Record<string, unknown>, conv)))).filter(Boolean);
      if (!answers.length) return void res.status(202).end();
      res.status(200).json(Array.isArray(body) ? answers : answers[0]);
    });
    for (const m of ["get", "delete"] as const) router[m]("/mcp", (_req, res) => void res.status(405).set("Allow", "POST").end());
  }

  /** Added to the model's prompt by Open WebUI (on the website and in Discord conversations alike). */
  async instructions(conv?: Caller): Promise<string> {
    const intro = "These are the media server's own tools (the same as its Discord bot's commands), plus the Plex library and the download apps.";
    // Discord conversations get all of this (and more) in the bot's own prompt.
    if (conv && !isWeb(conv)) return intro;
    const lines = [
      intro,
      '- "Do we have X?" / "is X on Plex?": find_title and library_search check Plex\'s own library and mark what\'s there with ✅ on Plex. Never say something isn\'t on Plex until library_search with a shorter or differently spelled title (no "The", no year, no subtitle) also finds nothing. If there\'s a close match (another year, a sequel, the US version), name it instead of saying no.',
      "- Anything about one title: find_title gives its ref (movie/438631, show/1399); title_status with the ref shows Plex (season by season for shows), requests, downloads and a Diagnosis with Next steps. Follow the Next steps, then run title_status again to check before you answer.",
      '- Buffering or bad quality while watching: playback_check while it\'s playing. "What should I watch?": what_to_watch. A whole series of films: request_collection. Subtitle trouble: subtitles. Updates by email or phone push: notify.',
      "- Ask for new titles with request_movie or request_series (they show the request card); never add titles to Radarr or Sonarr another way. Already requested by someone else? Requesting it again gives them their own live tracker (🔔 Notify me) instead of asking twice.",
    ];
    if (conv) {
      const member = conv.ownerId ? await this.member(conv.ownerId) : null;
      if (member) {
        lines.push(
          isWebUser(conv.ownerId)
            ? `- You're talking with ${member.displayName} on the website. They don't use Discord: commands run as them${this.isAdmin(member) ? " (they're an admin)" : ""}, and never suggest Discord to them.`
            : `- You're talking with ${member.displayName} on the website. Their account is linked to their Discord account, so commands run as them${this.isAdmin(member) ? " (they're an admin)" : ""}.`,
          "- What a command shows appears in the chat as a card with working buttons, and a request's card turns into its live tracker. Don't repeat what a card says: add a short line at most. Press a button for them with press_button only if they already said which one; otherwise let them tap it.",
        );
        if (this.isAdmin(member))
          lines.push(
            "- As an admin: admin_auto_status shows the automations (stuck downloads, bad files, missing episodes, health), admin_auto_run runs one now, and admin_auto_approvals has bad files waiting for their OK to replace.",
          );
      } else
        lines.push("- This website account can only look things up for now. To request or fix things, the server's admin has to let it in (they'll know how).");
    }
    return lines.join("\n");
  }

  // ---- the card app's reads -----------------------------------------------------------

  /** Live look-up cards: the same answer is shared for a few seconds (several cards, or several people). */
  private readonly lookups = new Map<string, { at: number; out: Promise<string | ToolOutput> }>();

  /** Runs a live card's look-up again and puts the new answer on the card. */
  private async rerun(card: StoredCard, viewer: GuildMember | null): Promise<StoredCard> {
    const cards = this.d.cards!;
    const live = card.live!;
    const tool = this.d.extra?.find((t) => t.name === live.tool);
    if (!tool || Date.now() - card.updatedAt < Math.min(4000, live.poll)) return card;
    const admin = this.isAdmin(viewer);
    const key = `${live.tool}|${JSON.stringify(live.args)}|${admin}`;
    let hit = this.lookups.get(key);
    if (!hit || Date.now() - hit.at > 4000) {
      hit = { at: Date.now(), out: tool.run(live.args, { admin, convId: card.conv, userId: viewer?.id ?? "", web: true }) };
      this.lookups.set(key, hit);
      for (const [k, v] of this.lookups) if (Date.now() - v.at > 60_000) this.lookups.delete(k);
    }
    try {
      const out = await hit.out;
      if (typeof out === "string" || !out.card) return card;
      cards.edit(card.id, {
        content: out.card.content ?? "",
        embeds: out.card.embeds,
        components: out.card.components,
        ...(out.card.files ? { files: out.card.files } : {}),
      });
      // A title that finished downloading stops being live.
      cards.setLive(card.id, out.live ? { ...live, poll: out.live.poll } : undefined);
      return cards.get(card.id) ?? card;
    } catch {
      return card; // the apps are down: keep what it showed
    }
  }

  /** Presses already handled (the card app sends each tap with a one-time nonce). */
  private readonly nonces = new Map<string, number>();
  private readonly pressing = new Set<string>();

  /**
   * The card app reads through Open WebUI (as the person looking at it, identified by the
   * X-OpenWebUI-User-Id header): the app itself, a card's current state, or a button press
   * on a card. Presses go through here rather than tools/call because Open WebUI asks
   * "allow this tool call?" with the raw arguments for every tool call an app makes; a tap on
   * the card's own button is already the person saying yes.
   */
  async readResource(conv: Caller | undefined, uri: string): Promise<Record<string, unknown>> {
    const cards = this.d.cards;
    if (uri === CARD_URI && cards) {
      return { contents: [{ uri, mimeType: CARD_APP_MIME, text: cardAppHtml(), _meta: { ui: { csp: CARD_CSP, prefersBorder: false } } }] };
    }
    const m = /^mediahub:\/\/(card|press)\/([A-Za-z0-9_-]+)(?:\?(.*))?$/.exec(uri);
    if (!m || !cards) throw { code: -32002, message: `Resource not found: ${uri}` };
    const answer = (o: unknown) => ({ contents: [{ uri, mimeType: "application/json", text: JSON.stringify(o) }] });
    const q = new URLSearchParams(m[3] ?? "");
    const card = cards.get(m[2]!);
    if (!card) return answer({ error: "This card isn't around any more (cards are cleared after a few weeks).", gone: true });
    const owuiId = conv?.owuiId ?? "";
    const member = conv?.ownerId ? await this.member(conv.ownerId) : null;
    const admin = this.isAdmin(member);
    const mine = (owuiId && card.owner === owuiId) || (conv?.ownerId && conv.ownerId === card.discordId);
    if (!mine && !admin) return answer({ error: "This card belongs to someone else.", gone: true });

    if (m[1] === "card") {
      if (card.requestId !== undefined) this.d.refreshTracker?.(card.requestId);
      const fresh = card.live ? await this.rerun(card, member) : card;
      const read = cards.read(fresh);
      return answer(read.etag === q.get("v") ? { unchanged: true, etag: read.etag, poll: read.poll } : read);
    }

    // A tap on one of the card's buttons (or a pick from its menu).
    const button = q.get("button") ?? "";
    const choice = q.get("choice");
    const nonce = q.get("n") ?? "";
    const done = (error?: string) => answer({ ...cards.read(cards.get(card.id) ?? card), ...(error ? { error } : {}) });
    if (!member) return done(NOT_LINKED.replace(/ \(find_title.*?\)/, ""));
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(nonce)) return done("That tap didn't come from the card.");
    for (const [k, at] of this.nonces) if (Date.now() - at > 3_600_000) this.nonces.delete(k);
    if (this.nonces.has(nonce)) return done();
    this.nonces.set(nonce, Date.now());
    const target = this.cardTarget(card);
    if (!target || !hasControl(target.components, button)) return done("That button isn't on the card any more.");
    if (choice !== null) {
      const menu = target.components.flatMap((r) => (r.components ?? []) as Array<Record<string, unknown>>).find((x) => x.custom_id === button);
      if (!((menu?.options as Array<{ value: string }> | undefined) ?? []).some((o) => String(o.value) === choice))
        return done("That isn't one of the menu's choices.");
    }
    if (this.pressing.has(card.id)) return done("Still working on your last tap…");
    this.pressing.add(card.id);
    try {
      const by: Caller = { id: card.conv, where: "web", ownerId: member.id, ownerName: member.displayName, owuiId };
      log.info(`ai: ${member.displayName} (website) tapped ${button}${choice !== null ? ` → ${choice}` : ""} on a card`);
      const run = await this.press(by, member, target, button, choice === null ? undefined : [choice]);
      return done(run.error);
    } catch (err) {
      log.warn(`ai: a website tap on ${button} failed: ${(err as Error).message}`);
      return done(`That didn't work: ${(err as Error).message}`);
    } finally {
      this.pressing.delete(card.id);
    }
  }

  private async rpc(msg: Record<string, unknown>, conv?: Caller): Promise<Record<string, unknown> | undefined> {
    const id = msg?.id;
    if (id === undefined || id === null) return undefined; // a notification
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    const params = (msg.params ?? {}) as Record<string, unknown>;
    switch (msg.method) {
      case "initialize":
        return ok({
          protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
          capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
          serverInfo: { name: "mediahub-bot", version: "1.0.0" },
          instructions: await this.instructions(conv),
        });
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: await this.list(conv) });
      case "tools/call":
        return ok(await this.call(conv, String(params.name ?? ""), (params.arguments as Record<string, unknown>) ?? {}));
      case "resources/list":
        return ok({
          resources: this.d.cards ? [{ uri: CARD_URI, name: "card", title: "The bot's cards", mimeType: CARD_APP_MIME, _meta: { ui: { csp: CARD_CSP } } }] : [],
        });
      case "resources/templates/list":
        return ok({ resourceTemplates: [] });
      case "resources/read":
        try {
          return ok(await this.readResource(conv, String(params.uri ?? "")));
        } catch (err) {
          const e = err as { code?: number; message?: string };
          return { jsonrpc: "2.0", id, error: { code: e.code ?? -32603, message: e.message ?? "Internal error" } };
        }
      default:
        // Includes the newer protocol's server/discover probe: any error makes clients fall back to initialize.
        return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${String(msg.method)}` } };
    }
  }
}
