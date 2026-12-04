/**
 * Small helpers used all over the bot: waiting, numbers and sizes in words,
 * HTML escaping, and repeating jobs that never overlap. No imports from the
 * rest of the bot except the logger, so anything can use it.
 */
import { log } from "./logger.js";

/** A parsed JSON object from one of the apps' APIs (their shapes aren't typed here). */
export type Json = Record<string, any>;

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** "03"; "?" when it's missing. */
export const pad2 = (n: unknown) => String(n ?? "?").padStart(2, "0");

/** "S02E05". */
export const episodeCode = (season: unknown, episode: unknown) => `S${pad2(season)}E${pad2(episode)}`;

/** How far along a download is (0–100); undefined when its size isn't known. */
export function percentDone(size: number, left: number): number | undefined {
  return size > 0 ? Math.max(0, Math.min(100, Math.round(((size - left) / size) * 100))) : undefined;
}

/** "7.5 GB", "42 GB", "800 MB", in the same (binary) units Radarr and Sonarr show. `empty` for 0 / unknown. */
export function sizeLabel(bytes: number | undefined, empty = "?"): string {
  if (!bytes || !Number.isFinite(bytes)) return empty;
  const gb = bytes / 1024 ** 3;
  return gb >= 1 ? `${gb.toFixed(gb >= 10 ? 0 : 1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

/** "2 h 10 min", "45 min". */
export function durationLabel(minutes: number): string {
  const m = Math.round(minutes);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
}

/** "in 3 hours", "2 days ago" (plain words, for the AI, email and push; Discord has its own <t:…:R>). */
export function ago(when: string | number | undefined, now = Date.now()): string {
  if (!when) return "unknown time";
  const t = typeof when === "number" ? when : Date.parse(when);
  if (!Number.isFinite(t)) return "unknown time";
  const d = t - now;
  const a = Math.abs(d);
  const [n, unit] =
    a < 3_600_000
      ? [Math.max(1, Math.round(a / 60_000)), "minute"]
      : a < 86_400_000
        ? [Math.round(a / 3_600_000), "hour"]
        : [Math.round(a / 86_400_000), "day"];
  const s = `${n} ${unit}${n === 1 ? "" : "s"}`;
  return d > 0 ? `in ${s}` : `${s} ago`;
}

/** "1 episode", "3 episodes". */
export const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

export const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * Runs `fn` every `everyMs`, never two at once (a slow run just delays the
 * next), logging failures instead of crashing. The timer doesn't keep the
 * process alive. Returns a stop function.
 */
export function repeat(name: string, everyMs: number, fn: () => Promise<unknown> | unknown, opts: { firstMs?: number } = {}): () => void {
  let running = false;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const run = async () => {
    if (stopped) return;
    if (!running) {
      running = true;
      try {
        await fn();
      } catch (err) {
        log.warn(`${name} failed: ${(err as Error).message}`);
      } finally {
        running = false;
      }
    }
    if (!stopped) timer = setTimeout(run, everyMs).unref();
  };
  timer = setTimeout(run, opts.firstMs ?? everyMs).unref();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
