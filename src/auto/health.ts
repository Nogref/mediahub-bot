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
  /** Checks in a row it's been gone (it only counts as fixed after CLEAR_CHECKS). */
  gone?: number;
  /** Reported as coming and going (stays quiet until it's down for FLAP_LONG_MS). */
  flapping?: boolean;
}
interface HealthState {
  open: Record<string, Tracked>;
  plexMapped?: boolean;
  /** When each problem was last reported, for spotting ones that keep coming and going. */
  reports?: Record<string, number[]>;
  /** When we last said a problem keeps coming and going (once a day each). */
  flapNoted?: Record<string, number>;
}

/** Indexers and download clients drop out briefly all the time; give them this long before saying anything. */
const FLAKY_GRACE_MS = 60 * 60_000;
/** Checks in a row a problem must be gone before it counts as fixed. */
const CLEAR_CHECKS = 2;
/** Reported this many times in a day: it's flapping, so stop reporting each time. */
const FLAP_REPORTS = 2;
/** A flapping problem that stays down this long gets reported after all. */
const FLAP_LONG_MS = 6 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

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
        // Keyed by the check, not its message: "failures: A" becoming "failures: A, B" is the same problem.
        key: `${app.key}:${source || String(h.message ?? "").slice(0, 80)}`,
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
    st.reports ??= {};
    st.flapNoted ??= {};
    for (const [k, ts] of Object.entries(st.reports)) {
      const recent = ts.filter((t) => now - t < DAY_MS);
      if (recent.length) st.reports[k] = recent;
      else delete st.reports[k];
    }
    for (const [k, t] of Object.entries(st.flapNoted)) if (now - t > DAY_MS) delete st.flapNoted[k];

    const found = await this.problems(st);
    const lines: string[] = [];
    let level: Report["level"] = "ok";
    const raise = (l: "warn" | "error") => {
      if (l === "error") level = "error";
      else if (level !== "error") level = "warn";
    };

    for (const p of found) {
      const t = (st.open[p.key] ??= { first: now, seen: 0, text: p.text, level: p.level });
      t.seen++;
      t.gone = 0;
      t.text = p.text;
      t.level = p.level;
      // Self-heal: re-test indexers / download clients (straight away, then at most hourly).
      if (p.heal && (!t.healedAt || now - t.healedAt > HEAL_EVERY_MS)) {
        t.healedAt = now;
        const path = p.heal.what === "indexers" ? "/indexer/testall" : "/downloadclient/testall";
        try {
          await p.heal.app.api.call(path, { method: "POST", timeoutMs: 60_000 });
          log.info(`auto: health watch re-tested ${p.heal.app.name} ${p.heal.what === "indexers" ? "indexers" : "download clients"}`);
        } catch (err) {
          log.info(`auto: re-testing ${p.heal.app.name} ${p.heal.what} didn't help: ${(err as Error).message}`);
        }
        if (t.seen === 1) continue; // see if that cleared it before telling anyone
      }
      if (t.reported) continue;
      // Indexers and download clients get an hour; everything else two checks in a row.
      if (t.seen < 2 || (p.heal && now - t.first < FLAKY_GRACE_MS)) continue;
      const before = st.reports[p.key] ?? [];
      if (before.length >= FLAP_REPORTS - 1 && now - t.first < FLAP_LONG_MS) {
        // It keeps coming and going: say so once a day, then only if it stays down for hours.
        t.flapping = true;
        if (!st.flapNoted[p.key]) {
          st.flapNoted[p.key] = now;
          lines.push(
            `🔁 ${p.text} It keeps coming and going (${before.length + 1} times today), so I'll only say more if it stays down for ${FLAP_LONG_MS / 3_600_000} hours.`,
          );
          raise("warn");
        }
        continue;
      }
      t.reported = true;
      st.reports[p.key] = [...before, now];
      const note = t.flapping
        ? ` (down for ${Math.round((now - t.first) / 3_600_000)} hours now)`
        : t.healedAt
          ? " (I re-tested it, but it's still failing)"
          : "";
      lines.push(`${p.level === "error" ? "🔴" : "🟠"} ${p.text}${note}`);
      raise(p.level);
    }
    const still = new Set(found.map((p) => p.key));
    for (const [k, t] of Object.entries(st.open)) {
      if (still.has(k)) continue;
      // Gone for one check isn't fixed yet (that's what makes flaky things chatty).
      t.gone = (t.gone ?? 0) + 1;
      if (t.gone < CLEAR_CHECKS) continue;
      if (t.reported && !t.flapping) lines.push(`🟢 Fixed${t.healedAt ? " (after the bot re-tested it)" : ""}: ${t.text}`);
      else if (t.reported || t.healedAt) log.info(`auto: health watch: cleared ${t.text}`);
      // A problem that came and went without being reported still counts toward "keeps coming and going".
      if (!t.reported && t.seen >= 2) st.reports[k] = [...(st.reports[k] ?? []), now];
      delete st.open[k];
    }
    this.d.store.kvSet(STATE_KEY, st);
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
