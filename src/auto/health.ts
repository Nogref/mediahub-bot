/**
 * The health watch (every 5 minutes). Services going up and down are the
 * status board's job; this watches the things inside them:
 *
 *  - Radarr / Sonarr / Lidarr's own health warnings (indexers failing, download
 *    client unreachable, root folder missing…). Indexer and download-client
 *    problems get a self-heal first: the bot re-tests them, which often clears them.
 *  - Free disk space on their folders (below AUTO_DISK_MIN_GB or 5%).
 *  - Plex remote access dropping (once it has worked).
 *
 * A problem is reported once it's been seen twice in a row, and again when it clears.
 */
import type { Config } from "../config.js";
import type { Store } from "../core/db.js";
import { request } from "../core/http.js";
import { log } from "../core/logger.js";
import { sizeLabel as gb } from "../core/util.js";
import type { ArrApp, Json } from "./arr.js";
import type { Report } from "./runner.js";

const STATE_KEY = "auto.health";
const HEAL_EVERY_MS = 60 * 60_000;

export interface Problem {
  key: string;
  level: "warn" | "error";
  text: string;
  /** Can the bot try to fix it? */
  heal?: { app: ArrApp; what: "indexers" | "downloadClients" };
}

interface Tracked {
  first: number;
  seen: number;
  reported?: boolean;
  text: string;
  level: "warn" | "error";
  healedAt?: number;
}
interface HealthState {
  open: Record<string, Tracked>;
  plexMapped?: boolean;
}

export interface HealthDeps {
  apps: ArrApp[];
  plex?: Config["plex"];
  store: Pick<Store, "kvGet" | "kvSet">;
  diskMinGb: number;
  now?: () => number;
}

/** Radarr/Sonarr health items → problems (notices are skipped). */
export function arrProblems(app: ArrApp, items: Json[]): Problem[] {
  return (items ?? [])
    .filter((h) => ["warning", "error"].includes(String(h.type ?? "").toLowerCase()))
    .map((h) => {
      const source = String(h.source ?? "");
      const heal =
        /Indexer/i.test(source) && !/NoIndexer|IndexerJackett|IndexerRssCheck|IndexerSearchCheck/i.test(source)
          ? ({ app, what: "indexers" } as const)
          : /DownloadClient/i.test(source) && !/NoDownloadClient/i.test(source)
            ? ({ app, what: "downloadClients" } as const)
            : undefined;
      return {
        key: `${app.key}:${source}:${String(h.message ?? "").slice(0, 80)}`,
        level: String(h.type).toLowerCase() === "error" ? "error" : "warn",
        text: `${app.name}: ${h.message ?? source}`,
        heal,
      } as Problem;
    });
}

/** Folders running out of room. */
export function diskProblems(disks: Json[], minGb: number): Problem[] {
  const seen = new Set<string>();
  const out: Problem[] = [];
  for (const d of disks) {
    const path = String(d.path ?? d.label ?? "?");
    const free = Number(d.freeSpace ?? 0);
    const total = Number(d.totalSpace ?? 0);
    if (!total || seen.has(path)) continue;
    seen.add(path);
    const pct = (free / total) * 100;
    const low = (minGb > 0 && free < minGb * 1024 ** 3) || pct < 5;
    if (!low) continue;
    out.push({
      key: `disk:${path}`,
      level: pct < 2 || free < 5 * 1024 ** 3 ? "error" : "warn",
      text: `Disk ${path} is nearly full: ${gb(free)} free of ${gb(total)} (${pct.toFixed(1)}%).`,
    });
  }
  return out;
}

export class HealthWatch {
  constructor(private readonly d: HealthDeps) {}

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  /** Everything wrong right now (and what self-heals it can try). */
  async problems(st: HealthState): Promise<Problem[]> {
    const out: Problem[] = [];
    const disks: Json[] = [];
    for (const app of this.d.apps) {
      try {
        out.push(...arrProblems(app, await app.api.call<Json[]>(`/health`)));
        if (app.key !== "lidarr") disks.push(...((await app.api.call<Json[]>(`/diskspace`).catch(() => [])) ?? []));
      } catch {
        // Unreachable: the status board reports that.
      }
    }
    out.push(...diskProblems(disks, this.d.diskMinGb));
    const plex = this.d.plex;
    if (plex) {
      try {
        const res = await request<Json>("Plex", `${plex.url}/myplex/account`, {
          headers: { "X-Plex-Token": plex.token, Accept: "application/json" },
          timeoutMs: 8000,
        });
        const a = res.MyPlex ?? res;
        const state = String(a.mappingState ?? "");
        if (state === "mapped") st.plexMapped = true;
        else if (st.plexMapped && state) {
          out.push({
            key: "plex:remote",
            level: "warn",
            text: `Plex remote access is down (${a.mappingError || state}). People outside your home can't stream until it's back.`,
          });
        }
      } catch (err) {
        log.debug(`auto: couldn't read Plex's remote access state: ${(err as Error).message}`);
      }
    }
    return out;
  }

  async run(): Promise<Report | undefined> {
    const now = this.now();
    const st = this.d.store.kvGet<HealthState>(STATE_KEY) ?? { open: {} };
    const found = await this.problems(st);
    const lines: string[] = [];
    let level: Report["level"] = "ok";
    const healed: string[] = [];

    for (const p of found) {
      const t = (st.open[p.key] ??= { first: now, seen: 0, text: p.text, level: p.level });
      t.seen++;
      t.text = p.text;
      t.level = p.level;
      // Self-heal: re-test indexers / download clients (at most hourly).
      if (p.heal && (!t.healedAt || now - t.healedAt > HEAL_EVERY_MS)) {
        t.healedAt = now;
        const path = p.heal.what === "indexers" ? "/indexer/testall" : "/downloadclient/testall";
        try {
          await p.heal.app.api.call(path, { method: "POST", timeoutMs: 60_000 });
          healed.push(`${p.heal.app.name} ${p.heal.what === "indexers" ? "indexers" : "download clients"}`);
        } catch (err) {
          log.info(`auto: re-testing ${p.heal.app.name} ${p.heal.what} didn't help: ${(err as Error).message}`);
        }
        continue; // see if that cleared it before telling anyone
      }
      if (t.seen >= 2 && !t.reported) {
        t.reported = true;
        lines.push(`${p.level === "error" ? "🔴" : "🟠"} ${p.text}${t.healedAt ? " (I re-tested it, but it's still failing)" : ""}`);
        if (p.level === "error") level = "error";
        else if (level !== "error") level = "warn";
      }
    }
    const still = new Set(found.map((p) => p.key));
    for (const [k, t] of Object.entries(st.open)) {
      if (still.has(k)) continue;
      if (t.reported) lines.push(`🟢 Fixed${t.healedAt ? " (after the bot re-tested it)" : ""}: ${t.text}`);
      else if (t.healedAt) lines.push(`🩹 Re-testing cleared it: ${t.text}`);
      delete st.open[k];
    }
    this.d.store.kvSet(STATE_KEY, st);
    if (healed.length) log.info(`auto: health watch re-tested ${healed.join(", ")}`);
    if (!lines.length) {
      const open = Object.keys(st.open).length;
      return { level: "info", title: "Health watch", lines: [], summary: open ? `${open} open problem${open === 1 ? "" : "s"}` : "all healthy" };
    }
    return {
      level,
      title: level === "ok" ? "Problems cleared" : "Something needs attention",
      lines,
      summary: `${Object.keys(st.open).length} open problem(s)`,
    };
  }
}
