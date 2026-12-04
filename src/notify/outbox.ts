/**
 * Everything the bot says that doesn't have to go through Discord: admin alerts
 * and personal updates by email (SMTP) and phone push (ntfy).
 *
 * Admin alerts: pushed straight away from ALERT_PUSH_LEVEL up (warn by default),
 * and emailed from ALERT_EMAIL_LEVEL up (everything by default), gathered into
 * one email per ALERT_DIGEST_MINUTES. Anything waiting for an admin's OK goes
 * out at once on both, with approve links when BOT_PUBLIC_URL is set.
 *
 * Personal updates (request done, download stuck, …) go through dm() in
 * core/discord.ts, which asks this outbox where each person wants them.
 */
import nodemailer, { type Transporter } from "nodemailer";
import type { AlertLevel, Config } from "../config.js";
import type { Store } from "../core/db.js";
import { request } from "../core/http.js";
import { log } from "../core/logger.js";
import { isWebUser } from "../core/people.js";
import { TtlCache } from "../core/ttlCache.js";
import { escapeHtml } from "../core/util.js";

export type { AlertLevel };

const RANK: Record<AlertLevel, number> = { info: 0, ok: 1, warn: 2, error: 3, action: 4 };
const ICON: Record<AlertLevel, string> = { info: "ℹ️", ok: "✅", warn: "⚠️", error: "🚨", action: "✋" };
const NTFY_TAG: Record<AlertLevel, string> = {
  info: "information_source",
  ok: "white_check_mark",
  warn: "warning",
  error: "rotating_light",
  action: "raised_hand",
};
const NTFY_PRIORITY: Record<AlertLevel, number> = { info: 2, ok: 2, warn: 3, error: 4, action: 4 };
const ALERT_DEDUPE_MS = 30 * 60_000;
const PERSON_DEDUPE_MS = 2 * 60_000;
const PREFS_KEY = "notify.people";

export interface NoteAction {
  label: string;
  url: string;
  /** Pressing it does the thing (ntfy sends a POST); otherwise it just opens the page. */
  post?: boolean;
}

export interface AdminNote {
  level: AlertLevel;
  title: string;
  text?: string;
  /** Same key within 30 minutes = sent once. */
  key?: string;
  /** Who raised it, e.g. "queue doctor" or "Radarr". */
  source?: string;
  link?: string;
  actions?: NoteAction[];
}

export interface PersonalNote {
  title?: string;
  text: string;
  link?: string;
}

/** How someone wants their updates. Discord members default to Discord, website people to email. */
export type Via = "discord" | "email" | "push" | "all";

export interface NotifyPrefs {
  via?: Via;
  email?: string;
  /** Their own ntfy topic (on the server's NTFY_URL). */
  push?: string;
}

export interface Contact {
  name?: string;
  email?: string;
}

export interface SentMail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface OutboxDeps {
  cfg: Pick<Config, "email" | "ntfy" | "alerts" | "publicUrl">;
  store: Pick<Store, "kvGet" | "kvSet">;
  /** Names the bot and its emails ("MediaHub" by default). */
  serverName?: () => string;
  /** Tests swap in a fake mailer. */
  mailer?: { sendMail(m: SentMail & { from: string }): Promise<unknown> };
}

export const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/i;
export const TOPIC_RE = /^[A-Za-z0-9_-]{4,64}$/;

export class Outbox {
  private mailer?: { sendMail(m: SentMail & { from: string }): Promise<unknown> };
  private digest: AdminNote[] = [];
  private digestTimer?: NodeJS.Timeout;
  private recentAlerts = new TtlCache<string, true>(ALERT_DEDUPE_MS, 2000);
  private recentPersonal = new TtlCache<string, true>(PERSON_DEDUPE_MS, 2000);
  private contact: (userId: string) => Contact | undefined = () => undefined;
  private stopped = false;

  constructor(private readonly d: OutboxDeps) {
    const e = d.cfg.email;
    if (d.mailer) this.mailer = d.mailer;
    else if (e) {
      const t: Transporter = nodemailer.createTransport({
        host: e.host,
        port: e.port,
        secure: e.secure,
        auth: e.user ? { user: e.user, pass: e.password ?? "" } : undefined,
        // Nothing in our messages should ever be read from disk or fetched from a URL.
        disableFileAccess: true,
        disableUrlAccess: true,
      });
      this.mailer = { sendMail: (m) => t.sendMail(m) };
    }
  }

  get emailOn() {
    return Boolean(this.mailer && this.d.cfg.email);
  }
  get pushOn() {
    return Boolean(this.d.cfg.ntfy);
  }
  /** Is there anywhere besides Discord for admin alerts to go? */
  get adminChannels(): string[] {
    const out: string[] = [];
    if (this.emailOn && this.d.cfg.email!.adminTo.length) out.push(`email (${this.d.cfg.email!.adminTo.join(", ")})`);
    if (this.pushOn && this.d.cfg.ntfy!.topic) out.push(`phone push (ntfy topic ${this.d.cfg.ntfy!.topic})`);
    return out;
  }
  get ntfyServer() {
    return this.d.cfg.ntfy?.url;
  }

  /** The AI module knows website people's (and linked members') email addresses. */
  setContacts(fn: (userId: string) => Contact | undefined) {
    this.contact = fn;
  }

  private name() {
    return this.d.serverName?.() || "MediaHub";
  }

  // ---- admin alerts -----------------------------------------------------------------------

  /** "<@123>" → the person's name, where we know it. */
  private named(s: string | undefined): string | undefined {
    return s?.replace(/<@!?(\d+)>/g, (m, id: string) => {
      const n = this.contact(id)?.name;
      return n ? `@${n}` : m;
    });
  }

  admin(raw: AdminNote): void {
    if (this.stopped) return;
    const note = { ...raw, title: this.named(raw.title)!, text: this.named(raw.text) };
    if (note.key && note.level !== "ok") {
      if (this.recentAlerts.has(note.key)) return;
      this.recentAlerts.set(note.key, true);
    }
    const { emailLevel, pushLevel, digestMinutes } = this.d.cfg.alerts;
    const topic = this.d.cfg.ntfy?.topic;
    if (topic && RANK[note.level] >= RANK[pushLevel])
      void this.push(topic, note).catch((err) => log.warn(`outbox: push to ntfy failed: ${(err as Error).message}`));
    const to = this.d.cfg.email?.adminTo ?? [];
    if (this.mailer && to.length && RANK[note.level] >= RANK[emailLevel]) {
      this.digest.push(note);
      if (note.level === "action" || digestMinutes === 0) void this.flushDigest();
      else if (!this.digestTimer) this.digestTimer = setTimeout(() => void this.flushDigest(), digestMinutes * 60_000).unref();
    }
  }

  /** Sends what's waiting for the admin email now. */
  async flushDigest(): Promise<void> {
    if (this.digestTimer) clearTimeout(this.digestTimer);
    this.digestTimer = undefined;
    const notes = this.digest.splice(0);
    const to = this.d.cfg.email?.adminTo ?? [];
    if (!notes.length || !this.mailer || !to.length) return;
    const asks = notes.filter((n) => n.level === "action").length;
    const subject =
      notes.length === 1
        ? `${ICON[notes[0]!.level]} ${plain(notes[0]!.title)}`
        : `${asks ? ICON.action : notes.some((n) => RANK[n.level] >= RANK.warn) ? ICON.warn : ICON.info} ${this.name()}: ${notes.length} updates${asks ? ` (${asks} need${asks === 1 ? "s" : ""} your OK)` : ""}`;
    const text = notes.map((n) => noteText(n)).join("\n\n――――――――\n\n");
    const html = page(this.name(), notes.map((n) => noteHtml(n)).join('<hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0">'));
    await this.mail(to.join(", "), subject, text, html);
  }

  private async mail(to: string, subject: string, text: string, html: string): Promise<boolean> {
    if (!this.mailer || !this.d.cfg.email) return false;
    try {
      await this.mailer.sendMail({ from: this.d.cfg.email.from, to, subject: subject.slice(0, 160), text, html });
      log.info(`outbox: emailed "${subject.slice(0, 80)}" to ${to.replace(/(^|, )([^@,]{0,2})[^@,]*@/g, "$1$2…@")}`);
      return true;
    } catch (err) {
      log.warn(`outbox: email failed: ${(err as Error).message}`);
      return false;
    }
  }

  private async push(topic: string, note: AdminNote | (PersonalNote & { level?: AlertLevel; actions?: NoteAction[] })): Promise<boolean> {
    const n = this.d.cfg.ntfy;
    if (!n) return false;
    const level = note.level ?? "info";
    const body = {
      topic,
      title: plain(note.title ?? this.name()).slice(0, 250),
      message: (note.text ? plainMarkdown(note.text) : plain(note.title ?? "")).slice(0, 3800) || " ",
      priority: NTFY_PRIORITY[level],
      tags: [NTFY_TAG[level]],
      markdown: true,
      click: note.link,
      actions: (note.actions ?? [])
        .slice(0, 3)
        .map((a) => (a.post ? { action: "http", label: a.label, url: a.url, method: "POST", clear: true } : { action: "view", label: a.label, url: a.url })),
    };
    await request("ntfy", `${n.url}/`, {
      method: "POST",
      body,
      headers: n.token ? { Authorization: `Bearer ${n.token}` } : undefined,
      timeoutMs: 10_000,
    });
    log.info(`outbox: pushed "${body.title.slice(0, 60)}" to ntfy topic ${topic.slice(0, 3)}…`);
    return true;
  }

  // ---- people -----------------------------------------------------------------------------

  prefs(userId: string): NotifyPrefs {
    return this.d.store.kvGet<Record<string, NotifyPrefs>>(PREFS_KEY)?.[userId] ?? {};
  }

  setPrefs(userId: string, change: Partial<NotifyPrefs>): NotifyPrefs {
    const all = this.d.store.kvGet<Record<string, NotifyPrefs>>(PREFS_KEY) ?? {};
    const next: NotifyPrefs = { ...all[userId], ...change };
    for (const k of Object.keys(next) as Array<keyof NotifyPrefs>) if (next[k] === undefined || next[k] === "") delete next[k];
    if (Object.keys(next).length) all[userId] = next;
    else delete all[userId];
    this.d.store.kvSet(PREFS_KEY, all);
    return next;
  }

  /** Their email: the one they set, else the one their website account has. */
  emailFor(userId: string): string | undefined {
    return this.prefs(userId).email ?? this.contact(userId)?.email;
  }

  /** Where someone's updates go by default. */
  viaFor(userId: string): Via {
    return this.prefs(userId).via ?? (isWebUser(userId) ? "email" : "discord");
  }

  /** dm() asks: try Discord, and/or the other channels too? */
  plan(userId: string): { discord: boolean; other: boolean } {
    const via = this.viaFor(userId);
    return { discord: !isWebUser(userId) && (via === "discord" || via === "all"), other: via !== "discord" };
  }

  /**
   * Sends a personal update by email and/or push. `fallback`: Discord didn't
   * work (DMs closed, website-only person, no Discord), so use whatever they have.
   */
  async person(userId: string, raw: PersonalNote, fallback = false): Promise<boolean> {
    if (this.stopped) return false;
    const note = { ...raw, title: this.named(raw.title), text: this.named(raw.text)! };
    const dedupe = `${userId}:${note.text.slice(0, 200)}`;
    if (this.recentPersonal.has(dedupe)) return true;
    const p = this.prefs(userId);
    const via = this.viaFor(userId);
    const address = this.emailFor(userId);
    const topic = this.pushOn ? p.push : undefined;
    const canEmail = Boolean(this.mailer && address);
    let email = false;
    let push = false;
    if (via === "all") [email, push] = [canEmail, Boolean(topic)];
    else if (via === "email") [email, push] = canEmail ? [true, false] : [false, Boolean(topic)];
    else if (via === "push") [email, push] = topic ? [false, true] : [canEmail, false];
    else if (fallback) [email, push] = topic ? [false, true] : [canEmail, false];
    if (!email && !push) return false;
    this.recentPersonal.set(dedupe, true);
    let ok = false;
    if (push) ok = (await this.push(topic!, note).catch((err) => (log.warn(`outbox: personal push failed: ${(err as Error).message}`), false))) || ok;
    if (email) {
      const subject = note.title ? plain(note.title) : firstLine(note.text);
      const html = page(
        this.name(),
        `${note.title ? `<h2 style="margin:0 0 12px;font-size:18px">${esc(plain(note.title))}</h2>` : ""}<div>${mdHtml(note.text)}</div>${note.link ? button("Open", note.link) : ""}`,
      );
      ok =
        (await this.mail(
          address!,
          subject,
          `${note.title ? `${plain(note.title)}\n\n` : ""}${plainMarkdown(note.text)}${note.link ? `\n\n${note.link}` : ""}`,
          html,
        )) || ok;
    }
    return ok;
  }

  /** A test message to an admin channel or a person: says what worked. */
  async test(userId?: string): Promise<string[]> {
    const done: string[] = [];
    const note = { title: "Test from the bot", text: "If you can read this, notifications reach you here. 👍" };
    if (!userId) {
      const topic = this.d.cfg.ntfy?.topic;
      if (topic && (await this.push(topic, { ...note, level: "info" }).catch(() => false))) done.push("phone push");
      const to = this.d.cfg.email?.adminTo ?? [];
      if (to.length && (await this.mail(to.join(", "), note.title, note.text, page(this.name(), mdHtml(note.text))))) done.push("email");
      return done;
    }
    const p = this.prefs(userId);
    if (p.push && this.pushOn && (await this.push(p.push, note).catch(() => false))) done.push("phone push");
    const address = this.emailFor(userId);
    if (address && (await this.mail(address, note.title, note.text, page(this.name(), mdHtml(note.text))))) done.push(`email (${address})`);
    return done;
  }

  stop() {
    this.stopped = true;
    if (this.digestTimer) clearTimeout(this.digestTimer);
  }
}

// ---- the one outbox the bot uses ------------------------------------------------------------

let current: Outbox | undefined;

export function setOutbox(o: Outbox | undefined) {
  current = o;
}
export function getOutbox(): Outbox | undefined {
  return current;
}

/** Admin alert by email/push (no-op when neither is set up). Discord posts stay with the caller. */
export function alertAdmins(note: AdminNote): void {
  current?.admin(note);
}

// ---- text ----------------------------------------------------------------------------------

type EmbedLike = { data?: EmbedData } & EmbedData;
interface EmbedData {
  title?: string;
  description?: string;
  url?: string;
  fields?: Array<{ name: string; value: string }>;
  footer?: { text?: string };
}

/** A Discord message (text, embeds, link buttons) as plain words for email/push. */
export function noteFromPayload(payload: unknown): PersonalNote {
  if (typeof payload === "string") return { text: discordText(payload) };
  const p = (payload ?? {}) as { content?: string; embeds?: EmbedLike[]; components?: unknown[] };
  const parts: string[] = [];
  let title: string | undefined;
  let link: string | undefined;
  if (p.content) parts.push(p.content);
  for (const raw of p.embeds ?? []) {
    const e: EmbedData = (raw as { data?: EmbedData }).data ?? raw;
    if (e.title && !title && !p.content) title = e.title;
    else if (e.title) parts.push(`**${e.title}**`);
    if (e.description) parts.push(e.description);
    for (const f of e.fields ?? []) parts.push(`**${f.name}:** ${f.value}`);
    if (e.url && !link) link = e.url;
  }
  for (const row of p.components ?? []) {
    const r = ((row as { toJSON?: () => unknown }).toJSON?.() ?? row) as { components?: Array<{ url?: string; label?: string }> };
    for (const c of r.components ?? []) if (c.url && !link) link = c.url;
  }
  return { title: title ? discordText(title) : undefined, text: discordText(parts.join("\n\n")) || (title ? discordText(title) : ""), link };
}

/** Discord-only markup made readable anywhere. */
export function discordText(s: string): string {
  return s
    .replace(/<t:(\d+)(?::([tTdDfFR]))?>/g, (_m, sec: string, style?: string) => when(Number(sec) * 1000, style))
    .replace(/<@&\d+>/g, "")
    .replace(/<@!?(\d+)>/g, "someone")
    .replace(/<#\d+>/g, "the Discord channel")
    .replace(/<a?:(\w+):\d+>/g, ":$1:")
    .replace(/^-# /gm, "")
    .replace(/\|\|(.+?)\|\|/g, "$1")
    .replace(/[ \t]+$/gm, "")
    .trim();
}

function when(ms: number, style?: string): string {
  if (style === "R" || !style) {
    const diff = ms - Date.now();
    const abs = Math.abs(diff);
    const unit =
      abs < 3_600_000
        ? [Math.max(1, Math.round(abs / 60_000)), "minute"]
        : abs < 86_400_000
          ? [Math.round(abs / 3_600_000), "hour"]
          : [Math.round(abs / 86_400_000), "day"];
    const words = `${unit[0]} ${unit[1]}${unit[0] === 1 ? "" : "s"}`;
    return diff >= 0 ? `in ${words}` : `${words} ago`;
  }
  const d = new Date(ms);
  return style === "t" || style === "T"
    ? d.toISOString().slice(11, 16) + " UTC"
    : d.toISOString().slice(0, 10) + (style === "d" || style === "D" ? "" : ` ${d.toISOString().slice(11, 16)} UTC`);
}

/** Markdown stripped for a subject line. */
export function plain(s: string): string {
  return discordText(s)
    .replace(/\*\*|__|~~|`/g, "")
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** Markdown kept light for text emails and ntfy (which renders it). */
function plainMarkdown(s: string): string {
  return discordText(s).replace(/\n{3,}/g, "\n\n");
}

function firstLine(s: string): string {
  const line = plain(s.split("\n").find((l) => l.trim()) ?? "");
  return line.length > 90 ? `${line.slice(0, 89)}…` : line || "An update";
}

function noteText(n: AdminNote): string {
  const head = `${ICON[n.level]} ${plain(n.title)}${n.source ? ` (${n.source})` : ""}`;
  const actions = (n.actions ?? []).map((a) => `${a.label}: ${a.url}`);
  return [head, n.text ? plainMarkdown(n.text) : "", n.link ?? "", ...actions].filter(Boolean).join("\n");
}

function noteHtml(n: AdminNote): string {
  const head = `<h2 style="margin:0 0 8px;font-size:17px">${ICON[n.level]} ${esc(plain(n.title))}</h2>`;
  const src = n.source ? `<div style="color:#6b7280;font-size:12px;margin-bottom:8px">${esc(n.source)}</div>` : "";
  const body = n.text ? `<div>${mdHtml(n.text)}</div>` : "";
  const btns = [...(n.link ? [button("Open", n.link, true)] : []), ...(n.actions ?? []).map((a, i) => button(a.label, a.url, i > 0))].join(" ");
  return `${head}${src}${body}${btns ? `<div style="margin-top:12px">${btns}</div>` : ""}`;
}

const esc = escapeHtml;

/** Just enough Markdown for our own messages: bold, italics, code, links, quotes, lines. */
export function mdHtml(s: string): string {
  const lines = esc(discordText(s)).split("\n");
  const out = lines.map((l) => {
    const quote = /^&gt; ?(.*)$/.exec(l);
    const body = (quote ? quote[1]! : l)
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>')
      .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2">$2</a>')
      .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
      .replace(/__(.+?)__/g, "<u>$1</u>")
      .replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, "$1<i>$2</i>")
      .replace(/`([^`]+)`/g, '<code style="background:#f3f4f6;padding:1px 4px;border-radius:4px">$1</code>')
      .replace(/^[•-] /, "• ");
    return quote ? `<blockquote style="margin:4px 0;padding-left:10px;border-left:3px solid #d1d5db;color:#374151">${body}</blockquote>` : body;
  });
  return out.join("<br>\n");
}

function button(label: string, url: string, secondary = false): string {
  const style = secondary
    ? "display:inline-block;padding:8px 14px;border-radius:8px;border:1px solid #d1d5db;color:#111827;text-decoration:none;font-weight:600"
    : "display:inline-block;padding:8px 14px;border-radius:8px;background:#e5a00d;color:#111827;text-decoration:none;font-weight:600";
  return `<a href="${esc(url)}" style="${style}">${esc(label)}</a>`;
}

function page(name: string, inner: string): string {
  return `<!doctype html><html><body style="margin:0;padding:24px;background:#f9fafb;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111827;line-height:1.5"><div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:20px">${inner}</div><div style="max-width:560px;margin:10px auto 0;color:#9ca3af;font-size:12px;text-align:center">${esc(name)} · sent by the media bot</div></body></html>`;
}
