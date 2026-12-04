/**
 * Who can do what on the Open WebUI website.
 *  - Accounts linked by hand to Discord members (/admin web link) act as that
 *    member, with their Discord powers.
 *  - With /admin web access, other Open WebUI accounts can act on their own,
 *    without Discord: every account Open WebUI has let in (role "user" or
 *    "admin", never "pending"), or only those in one Open WebUI group. Open
 *    WebUI admins get admin powers. Their ID in the bot is "web:<account>".
 *  - Anyone else only gets look-ups.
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
const ACCESS_KV = "ai.webAccess";
const PEOPLE_KV = "ai.webPeople";

export interface WebAccess {
  who: "linked" | "everyone" | "group";
  group?: string;
}

/** A website account as Open WebUI last described it (name, role, groups). */
export interface WebPerson {
  name: string;
  email?: string;
  role: string;
  groups: string[];
  seenAt: number;
}

export class WebLinks {
  /** `defaultWho`: who's let in before an admin chooses (everyone, when the bot runs without Discord). */
  constructor(
    private readonly store: Store,
    private readonly defaultWho: WebAccess["who"] = "linked",
  ) {}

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

  // ---- website accounts without Discord ------------------------------------------------

  access(): WebAccess {
    return this.store.kvGet<WebAccess>(ACCESS_KV) ?? { who: this.defaultWho };
  }

  setAccess(a: WebAccess) {
    this.store.kvSet(ACCESS_KV, a);
  }

  /** May an account with this Open WebUI role and groups act on its own (no Discord)? */
  allows(role: string, groups: string[]): boolean {
    const a = this.access();
    if (role !== "user" && role !== "admin") return false; // "pending" (or unknown): not let in by Open WebUI yet
    if (a.who === "everyone") return true;
    if (a.who === "group") return role === "admin" || groups.some((g) => g.toLowerCase() === (a.group ?? "").toLowerCase());
    return false;
  }

  people(): Record<string, WebPerson> {
    return this.store.kvGet<Record<string, WebPerson>>(PEOPLE_KV) ?? {};
  }

  person(owuiId: string): WebPerson | undefined {
    return this.people()[owuiId];
  }

  /** What Open WebUI says about an account (saved when it changes, or every 10 minutes). */
  remember(owuiId: string, p: Omit<WebPerson, "seenAt">) {
    const all = this.people();
    const was = all[owuiId];
    const same = was && was.name === p.name && was.email === p.email && was.role === p.role && was.groups.join(",") === p.groups.join(",");
    if (same && Date.now() - was.seenAt < 600_000) return;
    all[owuiId] = { ...p, seenAt: Date.now() };
    this.store.kvSet(PEOPLE_KV, all);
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
