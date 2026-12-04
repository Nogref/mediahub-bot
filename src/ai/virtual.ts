/**
 * Stand-in Discord interactions for the AI helper. When the model uses one of
 * the bot's own tools, the bot runs the real command (or presses the real
 * button) through the normal registry, with the person's own member object,
 * so permissions, limits and messages are exactly the same as typing it.
 * Whatever the command would reply is posted into the conversation instead:
 * the DM, the private thread, or the /ask reply.
 */
import { randomUUID } from "node:crypto";
import { ChannelType, type Client, type Guild, type GuildMember, type TextBasedChannel, type User } from "discord.js";

/** What a command sends: content, embeds, buttons… (builders or JSON). */
export type Payload = Record<string, unknown>;

export interface PostHandle {
  id: string;
  edit(p: Payload): Promise<void>;
  delete?(): Promise<void>;
}

/** Where a conversation's command output goes (see Outlet.post). */
export type Poster = (p: Payload) => Promise<PostHandle>;

/** A message the bot showed during a tool call, as plain JSON for summaries and buttons. */
export interface Shown {
  handle: PostHandle;
  content: string;
  embeds: Array<Record<string, unknown>>;
  components: Array<{ components?: Array<Record<string, unknown>> }>;
}

const json = (x: unknown): Record<string, unknown> =>
  x && typeof (x as { toJSON?: unknown }).toJSON === "function" ? (x as { toJSON(): Record<string, unknown> }).toJSON() : (x as Record<string, unknown>);

/** Turns a reply argument into something postable (drops ephemeral flags and reply-only options). */
export function toPayload(p: unknown): Payload {
  const o: Payload = typeof p === "string" ? { content: p } : { ...(p as Payload) };
  delete o.flags;
  delete o.ephemeral;
  delete o.fetchReply;
  delete o.withResponse;
  o.allowedMentions ??= { parse: [] };
  return o;
}

export interface VirtualDeps {
  client: Client;
  guild: Guild;
  member: GuildMember;
  user: User;
  channel: TextBasedChannel | null;
  post: Poster;
  /** Called whenever something is shown or changed, with the latest version. */
  shown: (s: Shown) => void;
  /** A chat on the Open WebUI website: what's shown are cards there, and one can become a request's live tracker. */
  web?: { bindTracker(cardId: string, requestId: number, header?: string): void };
}

/** Where a request's live tracker should live (see RequestEngine.track). */
export type TrackerHome = { channelId: string; messageId: string } | { web: (header?: string) => void };

/** Fields every stand-in interaction has. */
class VirtualBase {
  readonly id = randomUUID();
  readonly createdTimestamp = Date.now();
  readonly locale = "en-US";
  deferred = false;
  replied = false;
  ephemeral = false;
  /** The command tried to open a form (pop-up), which only the person can fill in. */
  neededForm = false;
  protected original?: Shown;
  private readonly byId = new Map<string, Shown>();

  constructor(protected readonly d: VirtualDeps) {}

  get client() {
    return this.d.client;
  }
  get guild() {
    return this.d.guild;
  }
  get guildId() {
    return this.d.guild.id;
  }
  get member() {
    return this.d.member;
  }
  get memberPermissions() {
    return this.d.member.permissions;
  }
  get user() {
    return this.d.user;
  }
  get channel() {
    return this.d.channel;
  }
  get channelId() {
    return this.d.channel?.id ?? null;
  }
  get applicationId() {
    return this.d.client.application?.id ?? "";
  }

  inGuild() {
    return true;
  }
  inCachedGuild() {
    return true;
  }
  isRepliable() {
    return true;
  }
  isChatInputCommand() {
    return false;
  }
  isCommand() {
    return false;
  }
  isAutocomplete() {
    return false;
  }
  isMessageComponent() {
    return false;
  }
  isButton() {
    return false;
  }
  isStringSelectMenu() {
    return false;
  }
  isAnySelectMenu() {
    return false;
  }
  isModalSubmit() {
    return false;
  }

  /** Posts a new message, or edits `target` (merging like Discord does: unset fields stay). */
  protected async put(p: unknown, target?: Shown): Promise<Shown> {
    const payload = toPayload(p);
    if (target) {
      await target.handle.edit(payload);
      if ("content" in payload) target.content = String(payload.content ?? "");
      if ("embeds" in payload) target.embeds = ((payload.embeds as unknown[]) ?? []).map(json);
      if ("components" in payload) target.components = ((payload.components as unknown[]) ?? []).map(json) as Shown["components"];
      this.d.shown(target);
      return target;
    }
    const handle = await this.d.post(payload);
    const s: Shown = {
      handle,
      content: String(payload.content ?? ""),
      embeds: ((payload.embeds as unknown[]) ?? []).map(json),
      components: ((payload.components as unknown[]) ?? []).map(json) as Shown["components"],
    };
    this.byId.set(handle.id, s);
    this.d.shown(s);
    return s;
  }

  protected asMessage(s: Shown) {
    return { id: s.handle.id, content: s.content, embeds: s.embeds, components: s.components, flags: { has: () => false } };
  }

  /**
   * When the conversation is the person's DM, the message this command is showing is
   * already in their DMs: request trackers keep that card updated instead of sending a copy.
   * On the website, the card in the chat becomes the tracker.
   */
  trackerHome(requestId?: number): TrackerHome | undefined {
    if (this.d.web) {
      const web = this.d.web;
      const cardId = this.original?.handle.id;
      if (!cardId || requestId === undefined) return undefined;
      return { web: (header) => web.bindTracker(cardId, requestId, header) };
    }
    const ch = this.d.channel;
    if (!ch || ch.type !== ChannelType.DM || !this.original) return undefined;
    return { channelId: ch.id, messageId: this.original.handle.id };
  }

  /** Where a request's tracker should live, for a message this command posted (a follow-up). */
  trackerHomeFor(messageId: string, requestId: number): TrackerHome | undefined {
    if (this.d.web) {
      const web = this.d.web;
      return { web: (header) => web.bindTracker(messageId, requestId, header) };
    }
    const ch = this.d.channel;
    return ch && ch.type === ChannelType.DM ? { channelId: ch.id, messageId } : undefined;
  }

  /** A card on the Open WebUI website (no 15-minute limit on edits). */
  isWebCard() {
    return Boolean(this.d.web);
  }

  async deferReply() {
    this.deferred = true;
  }
  async reply(p: unknown) {
    this.replied = true;
    this.original = await this.put(p, this.original);
    return this.asMessage(this.original);
  }
  async editReply(p: unknown) {
    this.original = await this.put(p, this.original);
    return this.asMessage(this.original);
  }
  async followUp(p: unknown) {
    return this.asMessage(await this.put(p));
  }
  async fetchReply() {
    return this.original ? this.asMessage(this.original) : undefined;
  }
  async deleteReply() {
    await this.original?.handle.delete?.();
  }
  async showModal() {
    this.neededForm = true;
  }
  get webhook() {
    return {
      editMessage: async (id: string, p: unknown) => {
        const s = this.byId.get(id) ?? (this.original?.handle.id === id ? this.original : undefined);
        return s ? this.asMessage(await this.put(p, s)) : undefined;
      },
      deleteMessage: async (id: string) => {
        await this.byId.get(id)?.handle.delete?.();
      },
    };
  }
}

type Opts = Record<string, unknown>;

/** /command as typed by the person, with the options the model chose. */
export class VirtualCommand extends VirtualBase {
  readonly commandName: string;
  private readonly sub: string | null;
  private readonly group: string | null;
  readonly options: Record<string, unknown>;

  /** `users`: the Discord users named in user options, fetched beforehand. */
  constructor(
    d: VirtualDeps,
    key: string,
    private readonly values: Opts,
    private readonly users: Map<string, User> = new Map(),
  ) {
    super(d);
    const parts = key.split(" ");
    this.commandName = parts[0]!;
    this.group = parts.length === 3 ? parts[1]! : null;
    this.sub = parts.length >= 2 ? parts.at(-1)! : null;
    const get = (name: string, required?: boolean) => {
      const v = this.values[name];
      if ((v === undefined || v === null || v === "") && required) throw new Error(`Missing the "${name}" option.`);
      return v === undefined || v === "" ? null : v;
    };
    this.options = {
      getSubcommand: (required = true) => {
        if (!this.sub && required) throw new Error("no subcommand");
        return this.sub;
      },
      getSubcommandGroup: () => this.group,
      getString: (n: string, r?: boolean) => (get(n, r) === null ? null : String(get(n, r))),
      getInteger: (n: string, r?: boolean) => {
        const v = get(n, r);
        return v === null ? null : Math.trunc(Number(v));
      },
      getNumber: (n: string, r?: boolean) => {
        const v = get(n, r);
        return v === null ? null : Number(v);
      },
      getBoolean: (n: string, r?: boolean) => {
        const v = get(n, r);
        return v === null ? null : v === true || v === "true";
      },
      getUser: (n: string, r?: boolean) => {
        const v = get(n, r);
        const u = v === null ? null : (this.users.get(String(v)) ?? null);
        if (!u && r) throw new Error(`I couldn't find that Discord user for "${n}".`);
        return u;
      },
      getMember: (n: string) => {
        const v = this.values[n];
        return v ? (this.users.get(String(v)) ?? null) : null;
      },
      getChannel: (n: string, r?: boolean) => {
        const v = get(n, r);
        return v === null ? null : (this.d.guild.channels.cache.get(String(v)) ?? null);
      },
      getRole: (n: string, r?: boolean) => {
        const v = get(n, r);
        return v === null ? null : (this.d.guild.roles.cache.get(String(v)) ?? null);
      },
      getAttachment: () => null,
      getFocused: () => "",
      get: (n: string) => (this.values[n] === undefined ? null : { name: n, value: this.values[n] }),
    };
  }

  override isChatInputCommand() {
    return true;
  }
  override isCommand() {
    return true;
  }
}

/** Typing into an option that suggests values (autocomplete). */
export class VirtualAutocomplete extends VirtualCommand {
  choices: Array<{ name: string; value: string | number }> = [];

  constructor(
    d: VirtualDeps,
    key: string,
    values: Opts,
    private readonly focused: string,
  ) {
    super(d, key, values);
    (this.options as Record<string, unknown>).getFocused = (full?: boolean) =>
      full ? { name: this.focused, value: String(values[this.focused] ?? "") } : String(values[this.focused] ?? "");
  }
  override isChatInputCommand() {
    return false;
  }
  override isAutocomplete() {
    return true;
  }
  async respond(choices: Array<{ name: string; value: string | number }>) {
    this.choices = choices;
  }
}

/** Pressing a button (or picking from a menu) on a message shown earlier. */
export class VirtualComponent extends VirtualBase {
  constructor(
    d: VirtualDeps,
    readonly customId: string,
    private readonly target: Shown,
    readonly values: string[] | undefined,
  ) {
    super(d);
  }
  get message() {
    return {
      id: this.target.handle.id,
      content: this.target.content,
      embeds: this.target.embeds,
      components: this.target.components,
      flags: { has: () => false },
    };
  }
  override isMessageComponent() {
    return true;
  }
  override isButton() {
    return !this.values;
  }
  override isStringSelectMenu() {
    return Boolean(this.values);
  }
  override isAnySelectMenu() {
    return Boolean(this.values);
  }
  async deferUpdate() {
    this.deferred = true;
    this.original = this.target;
  }
  async update(p: unknown) {
    this.replied = true;
    this.original = await this.put(p, this.target);
  }
}

/** What the person was shown, in plain text for the model (with the buttons it can press). */
export function describeShown(items: Shown[], max = 3500): string {
  const out: string[] = [];
  for (const s of items) {
    const lines: string[] = [];
    if (s.content) lines.push(s.content);
    for (const e of s.embeds) {
      if (e.title) lines.push(`**${String(e.title)}**`);
      if (e.description) lines.push(String(e.description));
      for (const f of (e.fields as Array<{ name: string; value: string }> | undefined) ?? []) lines.push(`${f.name}: ${f.value}`);
      const footer = (e.footer as { text?: string } | undefined)?.text;
      if (footer) lines.push(footer);
    }
    const buttons: string[] = [];
    for (const row of s.components) {
      for (const c of row.components ?? []) {
        if (c.type === 2 && c.custom_id)
          buttons.push(`"${String(c.label ?? c.emoji ?? "button")}" (button id: ${String(c.custom_id)}${c.disabled ? ", disabled" : ""})`);
        else if (c.type === 2 && c.url) buttons.push(`link "${String(c.label ?? "")}": ${String(c.url)}`);
        else if (c.type === 3 && c.custom_id) {
          const opts = ((c.options as Array<{ label: string; value: string }> | undefined) ?? []).map((o) => `${o.label} = ${o.value}`).join("; ");
          buttons.push(`menu (button id: ${String(c.custom_id)}) with choices: ${opts}`);
        }
      }
    }
    if (buttons.length) lines.push(`Buttons: ${buttons.join(" · ")}`);
    out.push(lines.join("\n"));
  }
  const text = out.join("\n---\n").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
