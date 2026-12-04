/**
 * What the bot's commands show on the Open WebUI website: each message a
 * command would post in Discord becomes a card, saved here and kept up to
 * date as the command edits it. The chat shows cards with the card app
 * (cardApp.ts), which reads them through the bot's MCP server and presses
 * their buttons.
 *
 * A card that became a request tracker is drawn from the tracker itself on
 * every read, so it stays live (and survives restarts) without anything
 * having to push updates into it.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Store } from "../core/db.js";
import type { Payload } from "./virtual.js";
import type { Json } from "../core/util.js";

export interface StoredCard {
  id: string;
  /** The website chat ("web:<chat id>"). */
  conv: string;
  /** Shown under this card (a reply to pressing one of its buttons). */
  parent?: string;
  /** Open WebUI user it was made for, and their linked Discord member. */
  owner: string;
  discordId: string;
  content: string;
  embeds: Json[];
  components: Json[];
  /** Attached pictures ("attachment://poster.jpg" in an embed) as data: URIs. */
  images: Record<string, string>;
  /** A live request tracker: drawn from the tracker, not from the fields above. */
  requestId?: number;
  /** The line above a tracker while it's running. */
  header?: string;
  /** A look-up card that stays live: the tool is run again when the card is read. */
  live?: { tool: string; args: Json; poll: number };
  deleted?: boolean;
  createdAt: number;
  updatedAt: number;
}

/** One row of buttons, or one menu, as the card app draws it. */
export type ViewRow =
  | { kind: "buttons"; buttons: Array<{ id?: string; url?: string; label: string; emoji?: ViewEmoji; style: number; disabled: boolean }> }
  | {
      kind: "select";
      id: string;
      placeholder: string;
      disabled: boolean;
      options: Array<{ label: string; value: string; description?: string; emoji?: ViewEmoji; default?: boolean }>;
    };
export type ViewEmoji = { text: string } | { url: string; name: string };

export interface CardView {
  id: string;
  content: string;
  embeds: Json[];
  rows: ViewRow[];
  deleted?: boolean;
  /** Request trackers: where it's at. */
  tracker?: { state: string; final: boolean };
  children: CardView[];
}

export interface CardRead {
  card: CardView;
  /** Changes whenever anything the card shows does. */
  etag: string;
  /** How soon to look again (ms); 0: it won't change any more. */
  poll: number;
}

export interface WebCardDeps {
  store: Store;
  /** A request tracker as a Discord payload, with its state. */
  tracker?: (requestId: number) => { payload: Payload; state: string; final: boolean } | undefined;
  /** Turns <@id>, <@&id> and <#id> into names. */
  names?: (text: string) => string;
}

const MAX_IMAGE = 1_500_000;
const KEEP_MS = 45 * 86_400_000;
const POLL_BY_STATE: Record<string, number> = { downloading: 5_000, approval: 15_000, searching: 15_000, stalled: 30_000, not_out: 60_000 };

const json = (x: unknown): Json => (x && typeof (x as { toJSON?: unknown }).toJSON === "function" ? (x as { toJSON(): Json }).toJSON() : (x as Json));

/** Pictures sent as files (Buffers) → data: URIs by file name. */
function imagesOf(files: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of Array.isArray(files) ? files : []) {
    const raw = f as { attachment?: unknown; name?: string; data?: { name?: string } };
    const buf = Buffer.isBuffer(f) ? f : Buffer.isBuffer(raw.attachment) ? raw.attachment : undefined;
    const name = raw.name ?? raw.data?.name;
    if (!buf || !name || buf.length > MAX_IMAGE) continue;
    const type = /\.png$/i.test(name) ? "image/png" : /\.gif$/i.test(name) ? "image/gif" : /\.webp$/i.test(name) ? "image/webp" : "image/jpeg";
    out[name] = `data:${type};base64,${buf.toString("base64")}`;
  }
  return out;
}

export class WebCards {
  constructor(private readonly d: WebCardDeps) {
    d.store.sql.exec(`
      CREATE TABLE IF NOT EXISTS web_cards (
        id TEXT PRIMARY KEY,
        conv TEXT NOT NULL,
        parent TEXT,
        updated_at INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS web_cards_conv ON web_cards (conv);
      CREATE INDEX IF NOT EXISTS web_cards_parent ON web_cards (parent);
    `);
  }

  private save(c: StoredCard) {
    this.d.store.sql
      .prepare(
        "INSERT INTO web_cards (id, conv, parent, updated_at, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data",
      )
      .run(c.id, c.conv, c.parent ?? null, c.updatedAt, JSON.stringify(c));
  }

  get(id: string): StoredCard | undefined {
    if (!/^c_[A-Za-z0-9_-]{16,40}$/.test(id)) return undefined;
    const row = this.d.store.sql.prepare("SELECT data FROM web_cards WHERE id = ?").get(id) as { data: string } | undefined;
    return row ? JSON.parse(row.data) : undefined;
  }

  children(id: string): StoredCard[] {
    return (this.d.store.sql.prepare("SELECT data FROM web_cards WHERE parent = ? ORDER BY rowid").all(id) as Array<{ data: string }>).map((r) =>
      JSON.parse(r.data),
    );
  }

  /** A new card. A reply to a reply goes under the first card, so cards nest one level. */
  create(at: { conv: string; owner: string; discordId: string; parent?: string }, p: Payload): StoredCard {
    const parent = at.parent ? (this.get(at.parent)?.parent ?? at.parent) : undefined;
    const now = Date.now();
    const c: StoredCard = {
      id: `c_${randomBytes(16).toString("base64url")}`,
      conv: at.conv,
      parent,
      owner: at.owner,
      discordId: at.discordId,
      content: String(p.content ?? ""),
      embeds: ((p.embeds as unknown[]) ?? []).map(json),
      components: ((p.components as unknown[]) ?? []).map(json),
      images: imagesOf(p.files),
      createdAt: now,
      updatedAt: now,
    };
    this.save(c);
    this.touch(parent);
    return c;
  }

  /** Like editing a Discord message: the fields given replace the old ones. */
  edit(id: string, p: Payload): StoredCard | undefined {
    const c = this.get(id);
    if (!c) return undefined;
    if ("content" in p) c.content = String(p.content ?? "");
    if ("embeds" in p) c.embeds = ((p.embeds as unknown[]) ?? []).map(json);
    if ("components" in p) c.components = ((p.components as unknown[]) ?? []).map(json);
    if ("files" in p) c.images = { ...c.images, ...imagesOf(p.files) };
    c.updatedAt = Date.now();
    this.save(c);
    this.touch(c.parent);
    return c;
  }

  delete(id: string) {
    const c = this.get(id);
    if (!c) return;
    c.deleted = true;
    c.updatedAt = Date.now();
    this.save(c);
    this.touch(c.parent);
  }

  /** From now on this card is the live tracker for a request. */
  bindTracker(id: string, requestId: number, header?: string) {
    const c = this.get(id);
    if (!c) return;
    c.requestId = requestId;
    c.header = header;
    c.updatedAt = Date.now();
    this.save(c);
  }

  /** Keeps a look-up card live (or stops it, with undefined). */
  setLive(id: string, live: StoredCard["live"]) {
    const c = this.get(id);
    if (!c) return;
    c.live = live;
    this.save(c);
  }

  private touch(id: string | undefined) {
    if (!id) return;
    this.d.store.sql.prepare("UPDATE web_cards SET updated_at = ? WHERE id = ?").run(Date.now(), id);
  }

  /** The newest card in a chat showing this button (for the model's press_button after a restart). */
  findButton(conv: string, customId: string): StoredCard | undefined {
    const rows = this.d.store.sql.prepare("SELECT data FROM web_cards WHERE conv = ? ORDER BY updated_at DESC LIMIT 50").all(conv) as Array<{ data: string }>;
    for (const r of rows) {
      const c = JSON.parse(r.data) as StoredCard;
      if (!c.deleted && c.components.some((row) => (row.components ?? []).some((x: Json) => x.custom_id === customId))) return c;
    }
    return undefined;
  }

  /** Cards nobody has looked at or changed for weeks. */
  prune(now = Date.now()) {
    return this.d.store.sql.prepare("DELETE FROM web_cards WHERE updated_at < ?").run(now - KEEP_MS).changes;
  }

  // ---- what the card app gets -----------------------------------------------------

  /** The message as Discord would show it: the tracker's current state for tracker cards. */
  payloadOf(c: StoredCard): { content: string; embeds: Json[]; components: Json[]; tracker?: { state: string; final: boolean } } {
    if (c.requestId !== undefined) {
      const t = this.d.tracker?.(c.requestId);
      if (t) {
        return {
          content: t.final ? "" : (c.header ?? String(t.payload.content ?? "")),
          embeds: ((t.payload.embeds as unknown[]) ?? []).map(json),
          components: ((t.payload.components as unknown[]) ?? []).map(json),
          tracker: { state: t.state, final: t.final },
        };
      }
    }
    return { content: c.content, embeds: c.embeds, components: c.components };
  }

  view(c: StoredCard, withChildren = true): CardView {
    const p = this.payloadOf(c);
    const names = this.d.names ?? ((s: string) => s);
    const img = (url: unknown) => {
      const u = typeof url === "string" ? url : undefined;
      if (!u) return undefined;
      const m = /^attachment:\/\/(.+)$/.exec(u);
      if (m) return c.images[m[1]!];
      return /^https?:\/\//.test(u) ? u : undefined;
    };
    const embeds = p.embeds.map((e) => ({
      color: e.color,
      title: e.title ? names(String(e.title)) : undefined,
      url: e.url,
      description: e.description ? names(String(e.description)) : undefined,
      author: e.author ? { name: e.author.name, url: e.author.url, icon: img(e.author.icon_url) } : undefined,
      fields: ((e.fields as Json[] | undefined) ?? []).map((f) => ({
        name: names(String(f.name ?? "")),
        value: names(String(f.value ?? "")),
        inline: Boolean(f.inline),
      })),
      thumbnail: img(e.thumbnail?.url),
      image: img(e.image?.url),
      footer: e.footer ? { text: names(String(e.footer.text ?? "")), icon: img(e.footer.icon_url) } : undefined,
      timestamp: e.timestamp,
    }));
    return {
      id: c.id,
      content: names(p.content),
      embeds,
      rows: c.deleted ? [] : rowsOf(p.components),
      deleted: c.deleted || undefined,
      tracker: p.tracker,
      children: withChildren
        ? this.children(c.id)
            .filter((x) => !x.deleted)
            .map((x) => this.view(x, false))
        : [],
    };
  }

  /** What the card app polls: the card (and the cards under it), and when to look again. */
  read(c: StoredCard): CardRead {
    const card = this.view(c);
    const etag = createHash("sha1").update(JSON.stringify(card)).digest("base64url").slice(0, 16);
    return { card, etag, poll: this.pollFor(c, card) };
  }

  private pollFor(c: StoredCard, v: CardView): number {
    if (v.tracker && !v.tracker.final) return POLL_BY_STATE[v.tracker.state] ?? 15_000;
    if (v.tracker?.final || c.deleted) return 0;
    // Live look-ups (downloads): at their own pace, slower once the card is old.
    if (c.live) return Date.now() - c.createdAt < 2 * 3_600_000 ? c.live.poll : Math.max(c.live.poll, 60_000);
    const idle = Date.now() - c.updatedAt;
    if (idle < 2 * 60_000) return 3_000;
    if (idle < 15 * 60_000) return 10_000;
    if (idle < 2 * 3_600_000) return 60_000;
    return 0;
  }
}

/** Discord components (rows of buttons, or a menu) → what the card app draws. */
export function rowsOf(components: Json[]): ViewRow[] {
  const rows: ViewRow[] = [];
  for (const row of components) {
    const items = (row.components ?? []) as Json[];
    const select = items.find((x) => x.type === 3);
    if (select) {
      rows.push({
        kind: "select",
        id: String(select.custom_id),
        placeholder: String(select.placeholder ?? "Choose…"),
        disabled: Boolean(select.disabled),
        options: ((select.options as Json[]) ?? []).map((o) => ({
          label: String(o.label),
          value: String(o.value),
          description: o.description ? String(o.description) : undefined,
          emoji: emojiOf(o.emoji),
          default: Boolean(o.default) || undefined,
        })),
      });
      continue;
    }
    const buttons = items
      .filter((x) => x.type === 2 && (x.custom_id || x.url))
      .map((b) => ({
        id: b.custom_id ? String(b.custom_id) : undefined,
        url: b.url ? String(b.url) : undefined,
        label: String(b.label ?? ""),
        emoji: emojiOf(b.emoji),
        style: Number(b.style ?? 2),
        disabled: Boolean(b.disabled),
      }));
    if (buttons.length) rows.push({ kind: "buttons", buttons });
  }
  return rows;
}

function emojiOf(e: unknown): ViewEmoji | undefined {
  if (!e) return undefined;
  if (typeof e === "string") return { text: e };
  const o = e as { id?: string; name?: string; animated?: boolean };
  if (o.id) return { url: `https://cdn.discordapp.com/emojis/${o.id}.${o.animated ? "gif" : "png"}?size=48`, name: o.name ?? "" };
  return o.name ? { text: o.name } : undefined;
}

/** Is a button (or menu) with this id on the card right now? */
export function hasControl(components: Json[], customId: string): boolean {
  return components.some((row) => ((row.components ?? []) as Json[]).some((x) => x.custom_id === customId && !x.disabled));
}
