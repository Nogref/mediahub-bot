/**
 * Runs the automations on their schedules. Each can be switched on or off
 * (/admin auto, remembered in the DB; the AUTO_* settings are the defaults)
 * and run on demand. What a run did comes back as a report, which the
 * automations module posts to Discord and sends by email / push.
 */
import type { AlertLevel } from "../config.js";
import type { Store } from "../core/db.js";
import { log } from "../core/logger.js";

export type AutoKey = "queue" | "badfiles" | "missing" | "health";

export interface Report {
  level: AlertLevel;
  title: string;
  lines: string[];
  /** One line for /admin auto status. */
  summary?: string;
  /** Only for whoever ran it by hand (not posted or sent anywhere). */
  quiet?: boolean;
}

export interface AutoJob {
  key: AutoKey;
  name: string;
  blurb: string;
  everyMs: number;
  /** The AUTO_* default. */
  defaultOn: boolean;
  /** Why it can't run here (a service it needs isn't set up). */
  missing?: string;
  /** First run this long after start (spreads them out). */
  firstMs?: number;
  run(manual: boolean): Promise<Report | undefined>;
}

interface JobState {
  on?: boolean;
  lastRun?: number;
  summary?: string;
  error?: string;
}

const STATE_KEY = "auto.runner";

export class AutoRunner {
  private timers = new Map<AutoKey, NodeJS.Timeout>();
  private running = new Set<AutoKey>();
  private soonTimers = new Map<AutoKey, NodeJS.Timeout>();
  private started = false;

  constructor(
    readonly jobs: AutoJob[],
    private readonly store: Pick<Store, "kvGet" | "kvSet">,
    private readonly report: (job: AutoJob, r: Report) => Promise<void>,
  ) {}

  job(key: string): AutoJob | undefined {
    return this.jobs.find((j) => j.key === key);
  }

  private state(): Partial<Record<AutoKey, JobState>> {
    return this.store.kvGet<Partial<Record<AutoKey, JobState>>>(STATE_KEY) ?? {};
  }
  private save(key: AutoKey, change: JobState) {
    const s = this.state();
    s[key] = { ...s[key], ...change };
    this.store.kvSet(STATE_KEY, s);
  }

  isOn(key: AutoKey): boolean {
    const j = this.job(key);
    if (!j || j.missing) return false;
    return this.state()[key]?.on ?? j.defaultOn;
  }

  setOn(key: AutoKey, on: boolean) {
    this.save(key, { on });
    if (this.started) this.schedule(this.job(key)!);
  }

  status() {
    const s = this.state();
    return this.jobs.map((j) => ({ key: j.key, name: j.name, blurb: j.blurb, on: this.isOn(j.key), missing: j.missing, everyMs: j.everyMs, ...s[j.key] }));
  }

  start() {
    if (this.started) return;
    this.started = true;
    for (const j of this.jobs) this.schedule(j);
  }

  private schedule(j: AutoJob) {
    const old = this.timers.get(j.key);
    if (old) clearTimeout(old);
    this.timers.delete(j.key);
    if (!this.isOn(j.key)) return;
    const last = this.state()[j.key]?.lastRun ?? 0;
    // Pick up where we left off after a restart, but never all at once.
    const wait = Math.max(j.firstMs ?? 60_000, last + j.everyMs - Date.now());
    const loop = (ms: number) => {
      const t = setTimeout(async () => {
        await this.run(j.key, false);
        if (this.started && this.isOn(j.key)) loop(j.everyMs);
      }, ms);
      t.unref();
      this.timers.set(j.key, t);
    };
    loop(Math.min(wait, j.everyMs));
  }

  /** Runs it again shortly (e.g. after a webhook says a file was imported); repeated calls coalesce. */
  soon(key: AutoKey, delayMs = 90_000) {
    if (!this.started || !this.isOn(key) || this.soonTimers.has(key)) return;
    const t = setTimeout(() => {
      this.soonTimers.delete(key);
      void this.run(key, false);
    }, delayMs);
    t.unref();
    this.soonTimers.set(key, t);
  }

  /** Runs one now. Returns its report (undefined: nothing to say, or it was already running). */
  async run(key: AutoKey, manual: boolean): Promise<Report | undefined> {
    const j = this.job(key);
    if (!j || j.missing || this.running.has(key)) return undefined;
    this.running.add(key);
    try {
      const r = await j.run(manual);
      this.save(key, { lastRun: Date.now(), summary: r?.summary ?? (r ? r.title : "nothing to do"), error: undefined });
      if (r && r.lines.length && !r.quiet)
        await this.report(j, r).catch((err) => log.warn(`auto: couldn't send the ${j.name} report: ${(err as Error).message}`));
      return r;
    } catch (err) {
      const msg = (err as Error).message;
      log.warn(`auto: ${j.name} failed: ${msg}`);
      this.save(key, { lastRun: Date.now(), error: msg.slice(0, 200) });
      return undefined;
    } finally {
      this.running.delete(key);
    }
  }

  stop() {
    this.started = false;
    for (const t of [...this.timers.values(), ...this.soonTimers.values()]) clearTimeout(t);
    this.timers.clear();
    this.soonTimers.clear();
  }
}

/**
 * Who's working on a title right now, so the queue doctor and the request
 * tracker's AI fixer don't both act on it. Keys: "movie:<tmdbId>", "tv:<tvdbId>".
 */
const claims = new Map<string, { by: string; until: number }>();
export function claim(key: string | undefined, by: string, ms: number) {
  if (key) claims.set(key, { by, until: Date.now() + ms });
}
export function claimedBy(key: string | undefined): string | undefined {
  if (!key) return undefined;
  const c = claims.get(key);
  if (!c) return undefined;
  if (c.until < Date.now()) {
    claims.delete(key);
    return undefined;
  }
  return c.by;
}
export function release(key: string | undefined, by: string) {
  if (key && claims.get(key)?.by === by) claims.delete(key);
}
