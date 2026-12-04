/**
 * Tiny levelled logger. Secrets in URLs (tokens/api keys in query strings) are
 * redacted. Besides the console (which Docker keeps), every line goes into a
 * buffer of the most recent LOG_BUFFER lines for the admin page, and, once
 * startLogFiles() is called, into a file per day in the data folder
 * (logs/bot-YYYY-MM-DD.log), kept for LOG_KEEP_DAYS.
 *
 * Lines start with their area, like "ai: …" or "discord: …"; the admin page
 * filters on it.
 */
import fs from "node:fs";
import path from "node:path";

export type Level = "debug" | "info" | "warn" | "error";
const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
// Read lazily so LOG_LEVEL from bot.env (loaded after import) still applies.
const threshold = () => order[(process.env.LOG_LEVEL?.trim().toLowerCase() as Level) || "info"] ?? order.info;

// Includes Subsonic's t (token), s (salt) and p (password) parameters.
const SECRET_PARAMS = /([?&](?:apikey|api_key|X-Plex-Token|token|secret|t|s|p)=)[^&\s]+/gi;

export function redact(text: string): string {
  return text.replace(SECRET_PARAMS, "$1***");
}

export interface LogEntry {
  id: number;
  at: number;
  level: Level;
  /** "ai", "discord", "auto", "requests"… (the word before the first colon), or "bot". */
  area: string;
  text: string;
}

const BUFFER = 5000;
const buffer: LogEntry[] = [];
let nextId = 1;
const listeners = new Set<(e: LogEntry) => void>();
let files: { dir: string; keepDays: number; day?: string } | undefined;

/** The area of a line: "ai" for "ai: answered …". */
export function areaOf(msg: string): string {
  return /^([a-z][a-z-]{1,15}):\s/.exec(msg)?.[1] ?? "bot";
}

function emit(level: Level, msg: string, extra?: unknown) {
  if (order[level] < threshold()) return;
  const at = Date.now();
  const text = redact(msg);
  const line = `${new Date(at).toISOString()} ${level.toUpperCase().padEnd(5)} ${text}`;
  const out = level === "error" || level === "warn" ? console.error : console.log;
  const more = extra === undefined ? undefined : extra instanceof Error ? redact(extra.stack ?? extra.message) : extra;
  if (more === undefined) out(line);
  else out(line, more);
  const full = more === undefined ? text : `${text}\n${typeof more === "string" ? more : safeJson(more)}`;
  const entry: LogEntry = { id: nextId++, at, level, area: areaOf(msg), text: full };
  buffer.push(entry);
  if (buffer.length > BUFFER) buffer.splice(0, buffer.length - BUFFER);
  if (files) writeFile(entry);
  for (const fn of listeners) {
    try {
      fn(entry);
    } catch {
      // a listener's problem is its own
    }
  }
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function writeFile(e: LogEntry) {
  const f = files!;
  const day = new Date(e.at).toISOString().slice(0, 10);
  try {
    if (f.day !== day) {
      f.day = day;
      fs.mkdirSync(f.dir, { recursive: true });
      pruneFiles(f.dir, f.keepDays, e.at);
    }
    fs.appendFileSync(path.join(f.dir, `bot-${day}.log`), `${new Date(e.at).toISOString()} ${e.level.toUpperCase().padEnd(5)} ${e.text}\n`);
  } catch {
    // A full or read-only disk mustn't take the bot down; the console still has it.
  }
}

function pruneFiles(dir: string, keepDays: number, now: number) {
  const cutoff = new Date(now - keepDays * 86_400_000).toISOString().slice(0, 10);
  for (const name of fs.readdirSync(dir)) {
    const m = /^bot-(\d{4}-\d{2}-\d{2})\.log$/.exec(name);
    if (m && m[1]! < cutoff) fs.rmSync(path.join(dir, name), { force: true });
  }
}

/** Also write every line to dir/bot-YYYY-MM-DD.log, keeping `keepDays` days (0: no files). */
export function startLogFiles(dir: string, keepDays: number) {
  files = keepDays > 0 ? { dir, keepDays } : undefined;
}

/** Recent lines, oldest first: after a line ID, at or above a level, in an area, containing text. */
export function recentLogs(f: { after?: number; level?: Level; area?: string; q?: string; limit?: number } = {}): LogEntry[] {
  const min = f.level ? order[f.level] : 0;
  const q = f.q?.toLowerCase();
  const out: LogEntry[] = [];
  for (let i = buffer.length - 1; i >= 0 && out.length < (f.limit ?? 500); i--) {
    const e = buffer[i]!;
    if (f.after !== undefined && e.id <= f.after) break;
    if (order[e.level] < min || (f.area && e.area !== f.area) || (q && !e.text.toLowerCase().includes(q))) continue;
    out.push(e);
  }
  return out.reverse();
}

/** The areas seen so far, most used first. */
export function logAreas(): string[] {
  const n = new Map<string, number>();
  for (const e of buffer) n.set(e.area, (n.get(e.area) ?? 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1]).map(([a]) => a);
}

/** Calls `fn` with every new line; returns a function that stops it. */
export function onLog(fn: (e: LogEntry) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const log = {
  debug: (m: string, e?: unknown) => emit("debug", m, e),
  info: (m: string, e?: unknown) => emit("info", m, e),
  warn: (m: string, e?: unknown) => emit("warn", m, e),
  error: (m: string, e?: unknown) => emit("error", m, e),
};
