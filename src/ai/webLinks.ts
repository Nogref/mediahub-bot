/**
 * Open WebUI accounts linked by hand to Discord members (/admin web link).
 * A linked account gets the same tools and powers on the website as that
 * member has in Discord; anyone else only gets look-ups.
 */
import type { Store } from "../core/db.js";

export interface WebLink {
  /** Open WebUI user ID. */
  owuiId: string;
  /** How Open WebUI shows them (name, then email), for lists and logs. */
  owuiName: string;
  discordId: string;
  linkedBy: string;
  at: number;
}

const KV = "ai.webLinks";

export class WebLinks {
  constructor(private readonly store: Store) {}

  private all(): Record<string, WebLink> {
    return this.store.kvGet<Record<string, WebLink>>(KV) ?? {};
  }

  get(owuiId: string): WebLink | undefined {
    return owuiId ? this.all()[owuiId] : undefined;
  }

  list(): WebLink[] {
    return Object.values(this.all()).sort((a, b) => a.owuiName.localeCompare(b.owuiName));
  }

  forDiscord(discordId: string): WebLink[] {
    return this.list().filter((l) => l.discordId === discordId);
  }

  set(link: WebLink) {
    this.store.kvSet(KV, { ...this.all(), [link.owuiId]: link });
  }

  remove(owuiId: string): WebLink | undefined {
    const all = this.all();
    const was = all[owuiId];
    if (!was) return undefined;
    delete all[owuiId];
    this.store.kvSet(KV, all);
    return was;
  }
}
