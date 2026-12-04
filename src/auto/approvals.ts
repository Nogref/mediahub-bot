/**
 * Things the automations want to do that need an admin's OK first (today:
 * replacing a bad file, which deletes it). Kept in the DB; decided from a
 * Discord button, the website, or a signed link in an email / push.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Store } from "../core/db.js";
import type { BadFile } from "./badFiles.js";

export type ApprovalState = "pending" | "approved" | "declined" | "done" | "failed";

export interface Approval {
  id: string;
  kind: "replace";
  createdAt: number;
  state: ApprovalState;
  file: BadFile;
  decidedBy?: string;
  decidedAt?: number;
  result?: string;
  /** The Discord post with the buttons, to update when it's decided elsewhere. */
  post?: { channelId: string; messageId: string };
}

const KEY = "auto.approvals";
const SECRET_KEY = "auto.linkSecret";
const KEEP = 200;
export const LINK_DAYS = 7;

export class Approvals {
  constructor(private readonly store: Pick<Store, "kvGet" | "kvSet">) {}

  all(): Approval[] {
    return this.store.kvGet<Approval[]>(KEY) ?? [];
  }
  get(id: string): Approval | undefined {
    return this.all().find((a) => a.id === id);
  }
  pending(): Approval[] {
    return this.all().filter((a) => a.state === "pending");
  }

  /** An open one for the same file, if any. */
  forFile(f: Pick<BadFile, "app" | "fileId">): Approval | undefined {
    return this.all().find((a) => a.file.app === f.app && a.file.fileId === f.fileId && (a.state === "pending" || a.state === "declined"));
  }

  create(file: BadFile): Approval {
    const a: Approval = { id: randomBytes(5).toString("hex"), kind: "replace", createdAt: Date.now(), state: "pending", file };
    this.store.kvSet(KEY, [a, ...this.all()].slice(0, KEEP));
    return a;
  }

  save(a: Approval) {
    this.store.kvSet(
      KEY,
      this.all().map((x) => (x.id === a.id ? a : x)),
    );
  }

  /** Claims a pending one for deciding (so two clicks can't both run it). */
  take(id: string, yes: boolean, by: string): Approval | undefined {
    const a = this.get(id);
    if (!a || a.state !== "pending") return undefined;
    a.state = yes ? "approved" : "declined";
    a.decidedBy = by;
    a.decidedAt = Date.now();
    this.save(a);
    return a;
  }

  // ---- signed links -------------------------------------------------------------------------

  private secret(): Buffer {
    let s = this.store.kvGet<string>(SECRET_KEY);
    if (!s) {
      s = randomBytes(32).toString("hex");
      this.store.kvSet(SECRET_KEY, s);
    }
    return Buffer.from(s, "hex");
  }

  sign(id: string, act: "yes" | "no", exp: number): string {
    return createHmac("sha256", this.secret()).update(`${id}.${act}.${exp}`).digest("base64url").slice(0, 32);
  }

  /** `${base}/auto/approve/<id>?act=yes&exp=…&sig=…` */
  link(base: string, id: string, act: "yes" | "no", now = Date.now()): string {
    const exp = Math.floor(now / 1000) + LINK_DAYS * 86_400;
    return `${base}/auto/approve/${id}?act=${act}&exp=${exp}&sig=${this.sign(id, act, exp)}`;
  }

  verify(id: string, act: string, exp: string, sig: string, now = Date.now()): "ok" | "expired" | "bad" {
    if (act !== "yes" && act !== "no") return "bad";
    const e = Number(exp);
    if (!Number.isInteger(e)) return "bad";
    const want = Buffer.from(this.sign(id, act, e));
    const got = Buffer.from(String(sig));
    if (want.length !== got.length || !timingSafeEqual(want, got)) return "bad";
    return e * 1000 < now ? "expired" : "ok";
  }
}
