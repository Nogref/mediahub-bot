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
 * powers; any other account gets the look-up tools only.
 */
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Router } from "express";
import type { Client, Guild, GuildMember, TextBasedChannel, User } from "discord.js";
import type { Access } from "../core/access.js";
import { log } from "../core/logger.js";
import type { CommandSpec, Registry } from "../core/registry.js";
import type { Store } from "../core/db.js";
import type { AiHelper, Conversation } from "./helper.js";
import { VirtualAutocomplete, VirtualCommand, VirtualComponent, describeShown, type Poster, type Shown, type VirtualDeps } from "./virtual.js";
import { toolFailure, type ExtraTool } from "./arrTools.js";
import type { WebLinks } from "./webLinks.js";

const BLOCKED = /^(ask|suggest|setup)( |$)/;
const KEY_KV = "ai.botToolsKey";
const SETTLE_MS = 800;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

interface CallResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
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
}

const isWeb = (c: Caller) => c.where === "web";
const NOT_LINKED =
  "This website account isn't linked to a Discord member yet, so I can only look things up (find_title, library_search, title_status, downloads, upcoming, recently_added). To request or fix things, an admin links it with /admin web link in Discord.";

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

  private extras(admin: boolean, lookupsOnly = false): ToolDef[] {
    return (this.d.extra ?? [])
      .filter((t) => (admin || !t.adminOnly) && (!lookupsOnly || (!t.adminOnly && !t.action)))
      .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
  }

  /** A website user, from Open WebUI's user ID (and the chat they're in). */
  webCaller(owuiUserId: string, chatId: string): Caller {
    const link = this.d.links?.get(owuiUserId);
    return { id: `web:${chatId || owuiUserId}`, where: "web", ownerId: link?.discordId ?? "", ownerName: link?.owuiName ?? `website user ${owuiUserId.slice(0, 8)}` };
  }

  async list(conv?: Caller): Promise<ToolDef[]> {
    // The automatic stall fixer has no conversation to show cards in: just the look-up/fix tools.
    if (conv?.where === "fix") return this.extras(true);
    const member = conv?.ownerId ? await this.member(conv.ownerId) : null;
    // A website account nobody linked (or whose member left the server): look-ups only.
    if (conv && isWeb(conv) && !member) return this.extras(false, true);
    const registry = this.d.registry();
    if (!registry) return [];
    const tools: ToolDef[] = registry.specs
      .filter((s) => !BLOCKED.test(s.key) && this.allowed(member, s))
      .map((s) => ({
        name: toolName(s.key),
        description: `Runs the bot's /${s.key} command for the person you're talking with (${s.description}). They see the bot's usual reply in Discord, with its buttons. Returns what they were shown.`,
        inputSchema: schemaFor(s),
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
        description: "The exact choices a command offers for an option as you type (like matching titles in the library), e.g. command \"redownload start\", option \"title\", text \"dune\".",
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
      ...this.extras(this.isAdmin(member)),
    );
    return tools;
  }

  // ---- tools/call --------------------------------------------------------------

  private async member(userId: string): Promise<GuildMember | null> {
    const g = this.d.guild();
    return g ? g.members.fetch(userId).catch(() => null) : null;
  }

  private spec(command: string): CommandSpec | undefined {
    const want = command.replace(/^\//, "").trim().toLowerCase();
    return this.d.registry()?.specs.find((s) => s.key === want || toolName(s.key) === toolName(want));
  }

  async call(conv: Caller | undefined, name: string, args: Record<string, unknown>): Promise<CallResult> {
    const fail = (text: string): CallResult => ({ content: [{ type: "text", text }], isError: true });
    if (!conv) return fail("The bot's tools only work in a chat it knows: a Discord conversation, or a chat on the website.");
    const web = isWeb(conv);
    const who = conv.where === "fix" ? "stall fixer" : `${conv.ownerName}${web && conv.ownerId ? " (website)" : ""}`;
    const extra = this.d.extra?.find((t) => t.name === name);
    if (extra) {
      const member = conv.ownerId ? await this.member(conv.ownerId) : null;
      if (web && !member && (extra.adminOnly || extra.action)) return fail(NOT_LINKED);
      const admin = conv.where === "fix" || this.isAdmin(member);
      if (extra.adminOnly && !admin) return fail(`${name} is for admins. title_status shows what members can do next.`);
      try {
        const text = await extra.run(args, { admin, convId: conv.id, userId: conv.ownerId });
        log.info(`ai: ${who} used ${name}${Object.keys(args).length ? ` ${JSON.stringify(args).slice(0, 160)}` : ""}`);
        return { content: [{ type: "text", text }] };
      } catch (err) {
        return fail(toolFailure(err));
      }
    }
    if (conv.where === "fix") return fail("The stall fixer can only use the look-up and fix tools.");
    const registry = this.d.registry();
    const guild = this.d.guild();
    const post = web ? this.webPoster(conv.id) : this.d.helper.outletFor(conv.id)?.post;
    if (!registry || !guild || !post) return fail("The bot isn't ready to show anything right now.");
    const member = conv.ownerId ? await this.member(conv.ownerId) : null;
    if (!member) return fail(web ? NOT_LINKED : "They aren't a member of the Discord server.");

    const shownNow = new Map<string, Shown>();
    const buttons = this.shown.get(conv.id) ?? new Map<string, Shown>();
    this.shown.set(conv.id, buttons);
    const channel = conv.channelId ? ((await this.d.client.channels.fetch(conv.channelId).catch(() => null)) as TextBasedChannel | null) : null;
    const deps: VirtualDeps = {
      client: this.d.client,
      guild,
      member,
      user: member.user,
      channel,
      post,
      shown: (s) => {
        shownNow.set(s.handle.id, s);
        for (const row of s.components) for (const c of row.components ?? []) if (c.custom_id) buttons.set(String(c.custom_id), s);
      },
    };
    const report = async (neededForm: boolean, what: string) => {
      await sleep(SETTLE_MS); // trackers and the like finish their first edit a moment later
      if (neededForm) return fail(`${what} opens a form, which only they can fill in. Ask them to type it themselves.`);
      const text = describeShown([...shownNow.values()]);
      const where = web ? "The bot's reply (summarize it for them; you can press its buttons with press_button)" : "Shown to them in Discord";
      return { content: [{ type: "text" as const, text: text ? `${where}:\n${text}` : `${what} finished without showing anything.` }] };
    };

    try {
      if (name === "press_button") {
        const id = String(args.button ?? "");
        const target = buttons.get(id);
        if (!target) return fail("That button isn't on anything shown in this conversation. Use a button id from an earlier result.");
        const choice = args.choice === undefined ? undefined : [String(args.choice)];
        const vi = new VirtualComponent(deps, id, target, choice);
        log.info(`ai: ${who} (via AI) pressed ${id}`);
        await registry.handle(vi as never);
        return report(vi.neededForm, "That button");
      }
      if (name === "suggest_values") {
        const spec = this.spec(String(args.command ?? ""));
        if (!spec || BLOCKED.test(spec.key)) return fail(`There's no command "${String(args.command)}".`);
        const option = String(args.option ?? "");
        const values = { ...((args.others as Record<string, unknown>) ?? {}), [option]: String(args.text ?? "") };
        const vi = new VirtualAutocomplete(deps, spec.key, values, option);
        await registry.handle(vi as never);
        if (!vi.choices.length) return { content: [{ type: "text", text: "No suggestions for that." }] };
        return { content: [{ type: "text", text: vi.choices.map((c) => `${c.name} → ${c.value}`).join("\n") }] };
      }
      const spec = this.d.registry()?.specs.find((s) => toolName(s.key) === name);
      if (!spec || BLOCKED.test(spec.key)) return fail(`There's no bot command called ${name}.`);
      if (!this.allowed(member, spec)) return fail(`They can't use /${spec.key} (it's for ${spec.gate === "admin" ? "admins" : "inviters"}).`);
      const users = new Map<string, User>();
      for (const o of spec.options as unknown as Array<{ name: string; type: number }>) {
        const raw = args[o.name];
        if (o.type !== 6 || raw === undefined || raw === null || raw === "") continue;
        const id = String(raw).replace(/[<@!>]/g, "");
        const u = await this.d.client.users.fetch(id).catch(() => null);
        if (u) users.set(String(raw), u);
      }
      const vi = new VirtualCommand(deps, spec.key, args, users);
      log.info(`ai: ${who} (via AI) ran /${spec.key}${Object.keys(args).length ? ` ${JSON.stringify(args).slice(0, 200)}` : ""}`);
      await registry.handle(vi as never);
      return report(vi.neededForm, `/${spec.key}`);
    } catch (err) {
      log.warn(`ai: bot tool ${name} failed: ${(err as Error).message}`);
      return fail(`That didn't work: ${(err as Error).message}`);
    }
  }

  forget(convId: string) {
    this.shown.delete(convId);
    this.web.delete(convId);
  }

  /** What commands showed in each website chat (the cards, kept up to date as they change). */
  private readonly web = new Map<string, { at: number; posts: Map<string, Record<string, unknown>> }>();

  private webPoster(convId: string): Poster {
    let chat = this.web.get(convId);
    if (!chat) {
      chat = { at: Date.now(), posts: new Map() };
      this.web.set(convId, chat);
      // Website chats don't end the way Discord conversations do: forget ones idle for a day.
      for (const [k, v] of this.web) if (Date.now() - v.at > 86_400_000) this.forget(k);
    }
    const posts = chat.posts;
    chat.at = Date.now();
    return async (p) => {
      const id = `web-${randomUUID()}`;
      posts.set(id, p);
      return {
        id,
        edit: async (e) => void posts.set(id, { ...(posts.get(id) ?? {}), ...e }),
        delete: async () => void posts.delete(id),
      };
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
      const conv: Caller | undefined = (chatId ? this.d.helper.byChatId(chatId) : undefined) ?? (owuiUser ? this.webCaller(owuiUser, chatId) : undefined);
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
      "- Ask for new titles with request_movie or request_series (they show the request card); never add titles to Radarr or Sonarr another way.",
    ];
    if (conv) {
      const member = conv.ownerId ? await this.member(conv.ownerId) : null;
      if (member) {
        lines.push(
          `- You're talking with ${member.displayName} on the website. Their account is linked to their Discord account, so commands run as them${this.isAdmin(member) ? " (they're an admin)" : ""}. Live request trackers go to their Discord DMs.`,
          "- Command results come back as text: tell them what happened in a sentence or two. To pick a search result or press any other button, use press_button with its button id.",
        );
      } else lines.push(`- This website account isn't linked to a Discord member, so only look-ups work. To request or fix things, an admin has to link it with /admin web link in Discord.`);
    }
    return lines.join("\n");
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
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "mediahub-bot", version: "1.0.0" },
          instructions: await this.instructions(conv),
        });
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: await this.list(conv) });
      case "tools/call":
        return ok(await this.call(conv, String(params.name ?? ""), (params.arguments as Record<string, unknown>) ?? {}));
      default:
        // Includes the newer protocol's server/discover probe: any error makes clients fall back to initialize.
        return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${String(msg.method)}` } };
    }
  }
}
