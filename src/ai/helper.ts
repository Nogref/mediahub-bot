/**
 * The AI helper's engine for Discord: one conversation per DM, /ask user or
 * private thread (plus the background fixers for stuck requests and the queue
 * doctor), each backed by a chat in Open WebUI. Turns in a conversation run
 * one at a time; across conversations at most AI_MAX_PARALLEL run at once.
 * Where the answer goes (a DM, a thread, an ephemeral reply) is the caller's
 * business, through an Outlet. Website chats don't come through here: Open
 * WebUI runs those itself and calls the bot's tools (botTools.ts).
 */
import type { Config } from "../config.js";
import type { Store } from "../core/db.js";
import { shortId, truncate } from "../core/discord.js";
import { ApiError } from "../core/http.js";
import { log } from "../core/logger.js";
import type { HelpLine } from "../core/registry.js";
import type { OpenWebUIClient, ToolCall, TurnResult } from "../services/openwebui.js";
import { offlineReply } from "./fallback.js";
import { renderAnswer, serverIds, type Reply } from "./format.js";
import type { Poster } from "./virtual.js";
import { fixPrompt, fixRequestText, parseFix, systemPrompt, type Asker, type StuckRequest, type Where } from "./prompt.js";

export interface Conversation {
  id: string;
  /** "dm:<user>", "ask:<user>", "thread:<thread>" or "fix:<request>". */
  key: string;
  where: Where | "fix";
  ownerId: string;
  ownerName: string;
  admin: boolean;
  /** DM channel, thread, or (for fixes) the admin log channel. */
  channelId?: string;
  chatId?: string;
  /** Open WebUI's last assistant message: the next turn hangs off it. */
  lastMessageId?: string;
  pending?: { messageId: string; callId: string; name: string; args: string };
  /** For fixes: the tracked request. */
  requestId?: number;
  system?: string;
  startedAt: number;
  lastActivityAt: number;
}

export interface Outlet {
  /** "💭 Thinking…" and friends; may be called several times. */
  progress(text: string): Promise<void>;
  /** The answer. */
  reply(replies: Reply[]): Promise<void>;
  /** A bot command's own message (cards, buttons, trackers), shown while the AI is still working. */
  post?: Poster;
}

/** The Open WebUI ID the bot's own tools are registered under. */
export const BOT_TOOLS_ID = "mediahub-bot";

export type { FixOutcome } from "../core/module.js";
import type { FixOutcome } from "../core/module.js";

export interface HelperDeps {
  cfg: Config & { ai: NonNullable<Config["ai"]> };
  store: Store;
  owui: OpenWebUIClient;
  help: () => HelpLine[];
  serverName: () => string;
  /** Tools attached to the model in Open WebUI: the default when no AI_*_TOOL_IDS are set. */
  modelTools?: () => string[];
  /** After every finished turn (for request trackers). */
  onTurn?: (conv: Conversation, result: TurnResult, startedAt: number) => void;
}

const KV = "ai.conversations";
const THREADS = "ai.threads";

/** Is this one of the helper's private threads? (Commands-only channels leave those alone.) */
export function isHelperThread(store: Store, channelId: string): boolean {
  return Boolean(store.kvGet<Record<string, unknown>>(THREADS)?.[channelId]);
}

export class AiHelper {
  private readonly chains = new Map<string, Promise<unknown>>();
  /** Where each running turn shows things (the bot's tools post here mid-turn). */
  private readonly outlets = new Map<string, Outlet>();
  private running = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly recent = new Map<string, number[]>();

  constructor(private readonly d: HelperDeps) {}

  // ---- conversations -------------------------------------------------------

  private all(): Record<string, Conversation> {
    return this.d.store.kvGet<Record<string, Conversation>>(KV) ?? {};
  }

  private save(c: Conversation) {
    const all = this.all();
    all[c.id] = c;
    this.d.store.kvSet(KV, all);
  }

  forget(id: string) {
    const all = this.all();
    delete all[id];
    this.d.store.kvSet(KV, all);
  }

  byId(id: string): Conversation | undefined {
    return this.all()[id];
  }

  /** The conversation an Open WebUI chat belongs to (the bot's tools get the chat ID in a header). */
  byChatId(chatId: string): Conversation | undefined {
    return Object.values(this.all()).find((c) => c.chatId === chatId);
  }

  /** Where the running turn of this conversation shows things, if one is running. */
  outletFor(convId: string): Outlet | undefined {
    return this.outlets.get(convId);
  }

  /** The latest saved copy (an earlier turn may have moved it on since it was loaded). */
  private fresh(c: Conversation): Conversation {
    return this.byId(c.id) ?? c;
  }

  private idleMs() {
    return this.d.cfg.ai.idleMinutes * 60_000;
  }

  isActive(c: Conversation, now = Date.now()) {
    // A pending approval keeps it open a while longer, so the buttons still work.
    return now - c.lastActivityAt < this.idleMs() * (c.pending ? 4 : 1);
  }

  /** The live conversation for this key, or a fresh one. */
  open(key: string, init: Pick<Conversation, "where" | "ownerId" | "ownerName" | "admin" | "channelId" | "requestId">): Conversation {
    const now = Date.now();
    const existing = Object.values(this.all()).find((c) => c.key === key);
    if (existing && this.isActive(existing, now)) {
      // Names and admin status can change between messages.
      Object.assign(existing, { ownerName: init.ownerName, admin: init.admin, channelId: init.channelId ?? existing.channelId });
      return existing;
    }
    if (existing) this.forget(existing.id);
    const c: Conversation = { id: shortId(), key, ...init, startedAt: now, lastActivityAt: now };
    this.save(c);
    return c;
  }

  /** Conversations that have gone quiet (the module archives their threads). */
  expire(now = Date.now()): Conversation[] {
    const all = this.all();
    const gone = Object.values(all).filter((c) => !this.isActive(c, now) && !this.chains.has(c.id));
    if (!gone.length) return [];
    for (const c of gone) delete all[c.id];
    this.d.store.kvSet(KV, all);
    return gone;
  }

  // ---- private threads ----------------------------------------------------

  threads(): Record<string, { ownerId: string; at: number }> {
    return this.d.store.kvGet<Record<string, { ownerId: string; at: number }>>(THREADS) ?? {};
  }

  addThread(threadId: string, ownerId: string) {
    const t = this.threads();
    const cutoff = Date.now() - 60 * 86_400_000;
    for (const [k, v] of Object.entries(t)) if (v.at < cutoff) delete t[k];
    t[threadId] = { ownerId, at: Date.now() };
    this.d.store.kvSet(THREADS, t);
  }

  // ---- limits ----------------------------------------------------------------

  /** Minutes until they can ask again, or 0. Admins aren't limited. */
  limited(userId: string, admin: boolean): number {
    const max = this.d.cfg.ai.hourlyLimit;
    if (admin || max <= 0) return 0;
    const now = Date.now();
    const times = (this.recent.get(userId) ?? []).filter((t) => now - t < 3_600_000);
    this.recent.set(userId, times);
    if (times.length < max) {
      times.push(now);
      return 0;
    }
    return Math.max(1, Math.ceil((times[0]! + 3_600_000 - now) / 60_000));
  }

  // ---- turns ---------------------------------------------------------------

  /** Runs `fn` after earlier turns in this conversation, inside the global limit. */
  private queue<T>(c: Conversation, out: Outlet | undefined, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(c.id) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        if (this.running >= this.d.cfg.ai.maxParallel) {
          await out?.progress("⏳ A few people are asking at once. You're next in line…").catch(() => undefined);
          await new Promise<void>((r) => this.waiting.push(r));
        }
        this.running++;
        if (out) this.outlets.set(c.id, out);
        try {
          return await fn();
        } finally {
          if (this.outlets.get(c.id) === out) this.outlets.delete(c.id);
          this.running--;
          this.waiting.shift()?.();
        }
      });
    this.chains.set(c.id, next);
    void next.finally(() => {
      if (this.chains.get(c.id) === next) this.chains.delete(c.id);
    });
    return next;
  }

  private systemFor(c: Conversation, asker: Asker): string {
    if (c.where === "fix") return fixPrompt(this.d.serverName(), this.d.cfg.ai.instructions, Boolean(this.d.cfg.ai.botToolsUrl));
    return systemPrompt({
      server: this.d.serverName(),
      asker,
      where: c.where,
      help: this.d.help(),
      extra: this.d.cfg.ai.instructions,
      botTools: Boolean(this.d.cfg.ai.botToolsUrl),
    });
  }

  /**
   * Members: AI_MEMBER_TOOL_IDS, else the model's own tools. Admins: AI_ADMIN_TOOL_IDS, else
   * the model's own tools, else the members'. Fixes: AI_FIX_TOOL_IDS, else the members'.
   */
  toolsFor(c: Pick<Conversation, "where" | "admin">): string[] {
    const ai = this.d.cfg.ai;
    const model = this.d.modelTools?.() ?? [];
    const member = ai.memberTools.length ? ai.memberTools : model;
    const base =
      c.where === "fix"
        ? ai.fixTools.length
          ? ai.fixTools
          : member
        : c.admin
          ? ai.adminTools.length
            ? ai.adminTools
            : model.length
              ? model
              : member
          : member;
    // The bot's own commands and its Radarr/Sonarr tools (for the stall fixer, just the latter).
    const bot = `server:mcp:${BOT_TOOLS_ID}`;
    return ai.botToolsUrl && !base.includes(bot) ? [...base, bot] : base;
  }

  private title(c: Conversation, text: string): string {
    const what = c.where === "fix" ? "fix" : c.admin ? "admin" : c.where;
    return truncate(`Discord · ${c.ownerName} · ${what} · ${text.replace(/\s+/g, " ")}`, 90);
  }

  private async runTurn(c: Conversation, text: string, asker?: Asker, titleText = text): Promise<TurnResult> {
    // The system prompt is fixed for the conversation (it's saved with the chat).
    c.system ??= this.systemFor(c, asker ?? { id: c.ownerId, name: c.ownerName, isAdmin: c.admin });
    // The bot's own tools find the conversation by chat ID while the reply is still running.
    const onChat = (chatId: string) => {
      c.chatId = chatId;
      this.save(c);
    };
    const opts = { title: this.title(c, titleText), system: c.system, text, toolIds: this.toolsFor(c), timeoutMs: this.d.cfg.ai.timeoutSeconds * 1000, onChat };
    try {
      return await this.d.owui.turn({ ...opts, chatId: c.chatId, parentId: c.lastMessageId });
    } catch (err) {
      // The chat was deleted in Open WebUI: start a new one.
      if (c.chatId && err instanceof ApiError && (err.status === 404 || err.status === 401 || err.status === 409)) {
        log.info(`ai: chat ${c.chatId} is gone (${err.message}); starting a new one`);
        c.chatId = undefined;
        c.lastMessageId = undefined;
        return this.d.owui.turn(opts);
      }
      throw err;
    }
  }

  private record(c: Conversation, r: TurnResult) {
    c.chatId = r.chatId;
    c.lastMessageId = r.messageId;
    c.pending = r.pending ? { messageId: r.messageId, callId: r.pending.callId, name: r.pending.name, args: r.pending.args } : undefined;
    c.lastActivityAt = Date.now();
    this.save(c);
    const who = c.where === "fix" ? `background job "${c.key}" for ${c.ownerName}` : `${c.ownerName} (${c.where})`;
    log.info(
      `ai: answered ${who}${r.pending ? ", waiting for an approval" : ""}${r.error ? ` with an error: ${String(r.error).slice(0, 120)}` : ""} · chat ${r.chatId}`,
    );
  }

  private reasonFor(err: unknown): string {
    if (err instanceof ApiError && err.kind === "timeout") return "⏱️ That took me too long, so I stopped.";
    if (err instanceof ApiError && (err.status === 401 || err.status === 403))
      return "🔑 I'm not set up right: the AI service turned me away. An admin needs to check my settings.";
    if (err instanceof ApiError && err.unreachable) return "😴 My AI brain is offline right now.";
    return "😕 Something went wrong while I was thinking.";
  }

  private answer(c: Conversation, r: TurnResult): Reply[] {
    if (r.error && !r.text && !r.pending) {
      log.warn(`ai: Open WebUI reported an error in chat ${r.chatId}: ${r.error}`);
      return [{ content: "😕 Something went wrong while I was working on that. Try again in a minute, or use the commands (`/help`)." }];
    }
    return renderAnswer({
      text: r.text,
      convId: c.id,
      pending: r.pending,
      servers: serverIds(this.toolsFor(c)),
      didSomething: r.calls.some((x) => x.status === "completed"),
    });
  }

  /** Sends what they said and posts the answer. */
  ask(c0: Conversation, text: string, out: Outlet, asker?: Asker): Promise<void> {
    // Touch the saved copy, not the caller's: theirs may predate the last turn.
    const touched = this.fresh(c0);
    touched.lastActivityAt = Date.now();
    this.save(touched);
    return this.queue(c0, out, async () => {
      const c = this.fresh(c0);
      const started = Date.now();
      await out.progress("💭 Thinking…").catch(() => undefined);
      // Moved on without answering an approval: that's a no.
      if (c.pending) {
        const p = c.pending;
        c.pending = undefined;
        await this.d.owui
          .resolve(c.chatId!, p.messageId, p.callId, false, 60_000)
          .catch((err) => log.debug(`ai: couldn't cancel a pending approval: ${(err as Error).message}`));
      }
      let r: TurnResult;
      try {
        r = await this.runTurn(c, text, asker);
      } catch (err) {
        log.warn(`ai: ${c.key} failed: ${(err as Error).message}`);
        await out.reply([{ content: offlineReply(this.reasonFor(err), text) }]);
        return;
      }
      this.record(c, r);
      await out.reply(this.answer(c, r));
      if (r.done) this.d.onTurn?.(c, r, started);
    });
  }

  /** "Go ahead" / "Don't" on a paused tool call. */
  resolve(c0: Conversation, approve: boolean, out: Outlet): Promise<TurnResult | undefined> {
    return this.queue(c0, out, async () => {
      const c = this.fresh(c0);
      const p = c.pending;
      if (!p || !c.chatId) {
        await out.reply([{ content: "That's already been dealt with." }]);
        return undefined;
      }
      const started = Date.now();
      await out.progress(approve ? "👍 On it…" : "👌 Okay, I won't. One moment…").catch(() => undefined);
      c.pending = undefined;
      this.save(c);
      let r: TurnResult;
      try {
        r = await this.d.owui.resolve(c.chatId, p.messageId, p.callId, approve, this.d.cfg.ai.timeoutSeconds * 1000);
      } catch (err) {
        log.warn(`ai: resolving ${p.name} in ${c.key} failed: ${(err as Error).message}`);
        await out.reply([{ content: offlineReply(this.reasonFor(err), "") }]);
        return undefined;
      }
      this.record(c, r);
      await out.reply(this.answer(c, r));
      if (r.done) this.d.onTurn?.(c, r, started);
      return r;
    });
  }

  /**
   * A request tracker has been stuck for a day: let the AI try to get it
   * moving. If Open WebUI pauses for approval, `onWaiting` posts the card.
   */
  async fix(
    stuck: StuckRequest | { label: string; text: string },
    owner: { requestId?: number; key?: string; userId: string; name: string; logChannelId?: string },
    onWaiting: (c: Conversation, replies: Reply[]) => Promise<void>,
  ): Promise<FixOutcome | undefined> {
    const c = this.open(owner.key ?? `fix:${owner.requestId}`, {
      where: "fix",
      ownerId: owner.userId,
      ownerName: owner.name,
      admin: true,
      channelId: owner.logChannelId,
      requestId: owner.requestId,
    });
    const text = "text" in stuck ? stuck.text : fixRequestText(stuck);
    let r: TurnResult;
    try {
      r = await this.queue(c, undefined, () => this.runTurn(c, text, undefined, stuck.label));
    } catch (err) {
      log.warn(`ai: couldn't run a fix for ${stuck.label}: ${(err as Error).message}`);
      this.forget(c.id);
      return undefined;
    }
    this.record(c, r);
    if (r.pending) {
      await onWaiting(c, this.answer(c, r)).catch(() => undefined);
      return { fixed: false, waiting: true, summary: `it wants to ${this.answerAction(r.pending, c)} and is waiting for an admin's OK` };
    }
    return { ...parseFix(r.text), text: r.text };
  }

  private answerAction(p: ToolCall, c: Conversation): string {
    const name = renderAnswer({ text: "", convId: c.id, pending: p, servers: serverIds(this.toolsFor(c)) })[0]!.content;
    return name
      .replace(/^✋ \*\*This needs your OK first:\*\* /, "")
      .split("\n")[0]!
      .toLowerCase();
  }
}
