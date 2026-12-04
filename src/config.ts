/**
 * Environment-driven configuration.
 *
 * Every integration is optional: if its variables are missing the matching
 * config block is `undefined`, and every module that needs it switches itself off.
 */
import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { log } from "./core/logger.js";

export interface ServiceConfig {
  url: string;
}
export interface KeyedServiceConfig extends ServiceConfig {
  apiKey: string;
}

export type AlertLevel = "info" | "ok" | "warn" | "error" | "action";

export interface Config {
  /** Optional: without it the bot runs for the website, email and phone push only. */
  discordToken?: string;
  /** The Discord server; "website" when the bot runs without Discord. */
  guildId: string;
  /** What to call the server in emails and on the website (default: the Discord server's name). */
  serverName?: string;
  adminRoleId?: string;
  /** Channels can also be set from Discord with /setup channels (stored in the DB, wins over env). */
  channels: { status?: string; notify?: string; admin?: string; music?: string; redownloadLog?: string; suggestions?: string };
  /** Public links shown to members; also settable with /setup links. */
  links: { requests?: string; aurral?: string; plezyRelay?: string };
  /** Ping roles. Unset ones are created by /setup and remembered in the DB. */
  roles: { movies?: string; tv?: string; music?: string; status?: string };
  invites: { inviterRoleId?: string; maxActive: number; expiryDays: 1 | 7 | 30 };
  dataDir: string;
  http: { port: number; webhookSecret?: string; timeoutMs: number };

  seerr?: KeyedServiceConfig & { publicUrl?: string; attributeUsers: boolean };
  plex?: ServiceConfig & { token: string; movieLibraries: string[] };
  tautulli?: KeyedServiceConfig;
  /** Subtitles: /subtitles finds, replaces and re-times them. */
  bazarr?: KeyedServiceConfig & { language: string };
  lidarr?: KeyedServiceConfig & {
    rootFolder?: string;
    qualityProfile?: string;
    metadataProfile?: string;
  };
  aurral?: KeyedServiceConfig;
  navidrome?: ServiceConfig;
  wizarr?: KeyedServiceConfig & { publicUrl?: string; serverIds: number[] };
  radarr?: ServiceConfig & { apiKey?: string };
  sonarr?: ServiceConfig & { apiKey?: string };

  music: { primary: "lidarr" | "aurral" };
  notify: {
    batchSeconds: number;
    dedupeHours: number;
    reconcileMinutes: number;
    trackDays: number;
  };
  status: {
    intervalSeconds: number;
    refreshMinutes: number;
    failThreshold: number;
    slowMs: number;
  };
  stats: { refreshMinutes: number };
  redownload: {
    dailyLimit: number;
    titleCooldownHours: number;
    maxActive: number;
    maxAttempts: number;
    attemptTimeoutHours: number;
  };
  /** AI helper through Open WebUI (/ask, DMs, @mentions). Off unless OPENWEBUI_URL, _API_KEY and _MODEL are set. */
  ai?: AiConfig;
  /** Email (SMTP) for admin alerts and people who'd rather get email. */
  email?: EmailConfig;
  /** ntfy phone push for admin alerts and people who subscribe to a topic. */
  ntfy?: { url: string; topic?: string; token?: string };
  /** Where admin alerts go besides Discord, and how often email is batched. */
  alerts: { emailLevel: AlertLevel; pushLevel: AlertLevel; digestMinutes: number };
  /** The bot's address as people's phones and browsers reach it (for approve links in email and push). */
  publicUrl?: string;
  auto: AutoConfig;
  /** The admin page (/admin): its password; the page is off without one. */
  adminPassword?: string;
  /** Days of daily log files to keep in the data folder (0: none). */
  logKeepDays: number;
  /** plex.tv base URL (only overridden in tests). */
  plexTvUrl: string;
  /** Present in the requested env contract; no feature reads it yet (see docs/troubleshooting.md, "Not used"). */
  promoteSecret?: string;
}

export interface EmailConfig {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  password?: string;
  from: string;
  /** Admin addresses (ADMIN_EMAIL, comma-separated). */
  adminTo: string[];
}

/** The automations (each can also be switched with /admin auto). */
export interface AutoConfig {
  queueDoctor: boolean;
  badFiles: boolean;
  missingSearch: boolean;
  healthWatch: boolean;
  /** How long a download may sit without progress before the doctor steps in. */
  stallHours: number;
  /** Fixes per title per week before the doctor gives up and asks an admin. */
  maxTries: number;
  /** Ask the AI helper about queue problems the doctor has no rule for. */
  aiFallback: boolean;
  /** Audio a file may have besides the title's original language (names, e.g. English). */
  languages: string[];
  missingHours: number;
  missingPerRun: number;
  diskMinGb: number;
}

export interface AiConfig extends KeyedServiceConfig {
  model: string;
  /**
   * Open WebUI tool IDs (e.g. server:mcp:radarr-safe) for members, admins and automatic
   * stall fixes. Empty = the tools attached to the model in Open WebUI (see AiHelper.toolsFor).
   */
  memberTools: string[];
  adminTools: string[];
  fixTools: string[];
  timeoutSeconds: number;
  maxParallel: number;
  idleMinutes: number;
  hourlyLimit: number;
  stallFixes: boolean;
  /** Extra instructions added to the bot's own (e.g. house rules). */
  instructions?: string;
  /**
   * The bot's own commands as tools for the model (an MCP server at /mcp). The address Open
   * WebUI reaches the bot at, e.g. http://mediahub-bot:8787; the bot registers itself there.
   */
  botToolsUrl?: string;
  /** Bearer key for /mcp (generated and remembered when not set). */
  botToolsKey?: string;
}

/**
 * The admins' running log: redownloads, missing searches, stuck requests and
 * automation reports. REDOWNLOAD_LOG_CHANNEL_ID (or /setup channels
 * redownload_log), else the admin channel.
 */
export const logChannelOf = (cfg: Pick<Config, "channels">): string | undefined => cfg.channels.redownloadLog ?? cfg.channels.admin;

function env(name: string): string | undefined {
  const v = process.env[name];
  if (v === undefined) return undefined;
  let t = v.trim();
  // A whole "NAME=value" line pasted into the value box (easy to do in Unraid's form).
  if (t.startsWith(`${name}=`)) {
    t = t.slice(name.length + 1).trim();
    log.warn(`config: ${name} was set to "${name}=…"; using just the part after the "=". Remove "${name}=" from the value to silence this.`);
  }
  return t === "" ? undefined : t;
}

function num(name: string, fallback: number, min = 0): number {
  const raw = env(name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) {
    log.warn(`config: ${name}="${raw}" is not a valid number >= ${min}; using ${fallback}`);
    return fallback;
  }
  return n;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = env(name)?.toLowerCase();
  if (raw === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(raw);
}

function list(name: string): string[] {
  return (env(name) ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Validates a base URL, strips trailing slashes and warns about localhost inside Docker. */
function url(name: string): string | undefined {
  const raw = env(name);
  if (!raw) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    log.error(`config: ${name}="${raw}" is not a valid URL (expected e.g. http://lidarr:8686). Ignoring it.`);
    return undefined;
  }
  if (!/^https?:$/.test(parsed.protocol)) {
    log.error(`config: ${name} must start with http:// or https://. Ignoring it.`);
    return undefined;
  }
  const host = parsed.hostname;
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") {
    log.warn(
      `config: ${name} points at ${host}. Inside a container that is the bot itself, not your server. ` +
        `Use the container name on a shared Docker network (e.g. http://lidarr:8686) or the Unraid host IP.`,
    );
  }
  return raw.replace(/\/+$/, "");
}

/** Builds a keyed service block only when both URL and key are present. */
function keyed(prefix: string): KeyedServiceConfig | undefined {
  const u = url(`${prefix}_URL`);
  const k = env(`${prefix}_API_KEY`);
  if (u && k) return { url: u, apiKey: k };
  if (u || k) log.warn(`config: ${prefix} needs both ${prefix}_URL and ${prefix}_API_KEY; ${prefix} features disabled.`);
  return undefined;
}

/**
 * Optional settings file in the data folder (default /data/bot.env, i.e. the
 * appdata share on Unraid). Container env wins when it has a non-empty value;
 * the file fills in everything else. This keeps the bot configured even if
 * the Unraid template loses its values.
 */
export function loadEnvFile(dataDir = process.env.DATA_DIR?.trim() || "/data"): string | undefined {
  const file = path.join(dataDir, "bot.env");
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const parsed = parseEnv(text);
  let applied = 0;
  for (const [k, v] of Object.entries(parsed)) {
    if (!process.env[k]?.trim()) {
      process.env[k] = v;
      applied++;
    }
  }
  log.info(`config: read ${applied} setting(s) from ${file}`);
  return file;
}

export function loadConfig(): Config {
  loadEnvFile();
  const discordToken = env("DISCORD_TOKEN");
  const guildId = env("GUILD_ID");
  if (discordToken && !guildId) {
    throw new Error(
      `GUILD_ID is missing: with DISCORD_TOKEN set, the bot needs the Discord server's ID. Set it in the container settings, ` +
        `or in bot.env in the data folder (/mnt/user/appdata/mediahub-bot/bot.env on Unraid). See .env.example.`,
    );
  }
  if (!discordToken) log.info("config: no DISCORD_TOKEN, so running without Discord (website, email and phone push only).");

  const seerrBase = keyed("SEERR");
  const lidarrBase = keyed("LIDARR");
  const wizarrBase = keyed("WIZARR");

  const plexUrl = url("PLEX_URL");
  const plexToken = env("PLEX_TOKEN");
  if (Boolean(plexUrl) !== Boolean(plexToken)) {
    log.warn("config: Plex needs both PLEX_URL and PLEX_TOKEN; Plex features disabled.");
  }

  const radarrUrl = url("RADARR_URL");
  const sonarrUrl = url("SONARR_URL");
  const navidromeUrl = url("NAVIDROME_URL");

  const primaryRaw = (env("MUSIC_REQUEST_TARGET") ?? "lidarr").toLowerCase();
  const primary: "lidarr" | "aurral" = primaryRaw === "aurral" ? "aurral" : "lidarr";
  if (primaryRaw !== "lidarr" && primaryRaw !== "aurral") {
    log.warn(`config: MUSIC_REQUEST_TARGET="${primaryRaw}" is not lidarr|aurral; using lidarr.`);
  }

  const expiryRaw = num("INVITER_EXPIRY_DAYS", 7, 1);
  const inviterExpiry: 1 | 7 | 30 = expiryRaw === 1 || expiryRaw === 30 ? expiryRaw : 7;
  if (![1, 7, 30].includes(expiryRaw)) log.warn(`config: INVITER_EXPIRY_DAYS must be 1, 7 or 30 (Wizarr's options); using 7.`);

  const serverIds = list("WIZARR_SERVER_IDS")
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0);

  const aiBase = keyed("OPENWEBUI");
  const aiModel = env("OPENWEBUI_MODEL");
  if (aiBase && !aiModel) log.warn("config: the AI helper needs OPENWEBUI_MODEL (the model's ID in Open WebUI); AI helper disabled.");
  /** "radarr-safe" and "server:mcp:radarr-safe" both work. */
  const toolIds = (name: string) => list(name).map((t) => (t.includes(":") ? t : `server:mcp:${t}`));
  const memberTools = toolIds("AI_MEMBER_TOOL_IDS");
  const adminTools = toolIds("AI_ADMIN_TOOL_IDS");
  const ai: AiConfig | undefined =
    aiBase && aiModel
      ? {
          ...aiBase,
          model: aiModel,
          memberTools,
          adminTools,
          fixTools: toolIds("AI_FIX_TOOL_IDS"),
          timeoutSeconds: num("AI_TIMEOUT_SECONDS", 300, 30),
          maxParallel: num("AI_MAX_PARALLEL", 2, 1),
          idleMinutes: num("AI_IDLE_MINUTES", 30, 5),
          hourlyLimit: num("AI_HOURLY_LIMIT", 30, 0),
          stallFixes: bool("AI_STALL_FIXES", true),
          instructions: env("AI_INSTRUCTIONS"),
          botToolsUrl: url("AI_BOT_TOOLS_URL"),
          botToolsKey: env("AI_BOT_TOOLS_KEY"),
        }
      : undefined;

  const level = (name: string, fallback: AlertLevel): AlertLevel => {
    const raw = env(name)?.toLowerCase();
    if (!raw) return fallback;
    const map: Record<string, AlertLevel> = {
      info: "info",
      all: "info",
      ok: "ok",
      warn: "warn",
      warning: "warn",
      error: "error",
      errors: "error",
      action: "action",
      approvals: "action",
    };
    if (map[raw]) return map[raw]!;
    log.warn(`config: ${name}="${raw}" isn't info, warn, error or action; using ${fallback}.`);
    return fallback;
  };
  const smtpHost = env("SMTP_HOST");
  const smtpPort = num("SMTP_PORT", 587, 1);
  const smtpUser = env("SMTP_USER");
  const smtpFrom = env("SMTP_FROM") ?? smtpUser;
  if (smtpHost && !smtpFrom) log.warn("config: email needs SMTP_FROM (or SMTP_USER) for the sender address; email disabled.");
  const email: EmailConfig | undefined =
    smtpHost && smtpFrom
      ? {
          host: smtpHost,
          port: smtpPort,
          secure: bool("SMTP_SECURE", smtpPort === 465),
          user: smtpUser,
          password: env("SMTP_PASSWORD"),
          from: smtpFrom,
          adminTo: list("ADMIN_EMAIL"),
        }
      : undefined;
  const ntfyTopic = env("NTFY_TOPIC");
  const ntfyUrl = url("NTFY_URL") ?? (ntfyTopic ? "https://ntfy.sh" : undefined);

  const cfg: Config = {
    discordToken,
    guildId: guildId ?? "website",
    serverName: env("SERVER_NAME"),
    adminRoleId: env("ADMIN_ROLE_ID"),
    channels: {
      status: env("STATUS_CHANNEL_ID"),
      notify: env("NOTIFY_CHANNEL_ID"),
      admin: env("ADMIN_CHANNEL_ID"),
      music: env("MUSIC_NOTIFY_CHANNEL_ID"),
      redownloadLog: env("REDOWNLOAD_LOG_CHANNEL_ID"),
      suggestions: env("SUGGESTIONS_CHANNEL_ID"),
    },
    links: {
      requests: url("REQUESTS_PUBLIC_URL"),
      aurral: url("AURRAL_PUBLIC_URL"),
      plezyRelay: url("PLEZY_RELAY_URL"),
    },
    roles: {
      movies: env("ROLE_MOVIES_ID"),
      tv: env("ROLE_TV_ID"),
      music: env("ROLE_MUSIC_ID"),
      status: env("ROLE_STATUS_ID"),
    },
    invites: {
      inviterRoleId: env("INVITER_ROLE_ID"),
      maxActive: num("INVITER_MAX_ACTIVE", 3, 0),
      expiryDays: inviterExpiry,
    },
    dataDir: env("DATA_DIR") ?? "/data",
    http: {
      port: num("WEBHOOK_PORT", 8787, 1),
      webhookSecret: env("WEBHOOK_SECRET"),
      timeoutMs: num("HTTP_TIMEOUT_MS", 10_000, 1000),
    },
    seerr: seerrBase && {
      ...seerrBase,
      publicUrl: url("SEERR_PUBLIC_URL"),
      attributeUsers: bool("SEERR_ATTRIBUTE_USERS", true),
    },
    plex: plexUrl && plexToken ? { url: plexUrl, token: plexToken, movieLibraries: list("PLEX_MOVIE_LIBRARIES") } : undefined,
    tautulli: keyed("TAUTULLI"),
    bazarr: (() => {
      const k = keyed("BAZARR");
      return k && { ...k, language: (env("BAZARR_LANGUAGE") ?? "en").toLowerCase().slice(0, 3) };
    })(),
    lidarr: lidarrBase && {
      ...lidarrBase,
      rootFolder: env("LIDARR_ROOT_FOLDER"),
      qualityProfile: env("LIDARR_QUALITY_PROFILE"),
      metadataProfile: env("LIDARR_METADATA_PROFILE"),
    },
    aurral: keyed("AURRAL"),
    navidrome: navidromeUrl ? { url: navidromeUrl } : undefined,
    wizarr: wizarrBase && {
      ...wizarrBase,
      publicUrl: url("WIZARR_PUBLIC_URL"),
      serverIds,
    },
    radarr: radarrUrl ? { url: radarrUrl, apiKey: env("RADARR_API_KEY") } : undefined,
    sonarr: sonarrUrl ? { url: sonarrUrl, apiKey: env("SONARR_API_KEY") } : undefined,
    music: { primary },
    notify: {
      batchSeconds: num("NOTIFY_BATCH_SECONDS", 60, 1),
      dedupeHours: num("NOTIFY_DEDUPE_HOURS", 6, 0),
      reconcileMinutes: num("REQUEST_RECONCILE_MINUTES", 10, 0),
      trackDays: num("REQUEST_TRACK_DAYS", 30, 1),
    },
    status: {
      intervalSeconds: num("STATUS_INTERVAL_SECONDS", 60, 15),
      refreshMinutes: num("STATUS_REFRESH_MINUTES", 5, 1),
      failThreshold: num("STATUS_FAIL_THRESHOLD", 2, 1),
      slowMs: num("STATUS_SLOW_MS", 2000, 100),
    },
    stats: { refreshMinutes: num("STATS_REFRESH_MINUTES", 30, 5) },
    redownload: {
      dailyLimit: num("REDOWNLOAD_DAILY_LIMIT", 2, 0),
      titleCooldownHours: num("REDOWNLOAD_TITLE_COOLDOWN_HOURS", 48, 0),
      maxActive: num("REDOWNLOAD_MAX_ACTIVE", 3, 1),
      maxAttempts: num("REDOWNLOAD_MAX_ATTEMPTS", 3, 1),
      attemptTimeoutHours: num("REDOWNLOAD_ATTEMPT_TIMEOUT_HOURS", 24, 1),
    },
    ai,
    email,
    ntfy: ntfyUrl ? { url: ntfyUrl, topic: ntfyTopic, token: env("NTFY_TOKEN") } : undefined,
    alerts: {
      emailLevel: level("ALERT_EMAIL_LEVEL", "info"),
      pushLevel: level("ALERT_PUSH_LEVEL", "warn"),
      digestMinutes: num("ALERT_DIGEST_MINUTES", 5, 0),
    },
    publicUrl: url("BOT_PUBLIC_URL"),
    adminPassword: env("ADMIN_PASSWORD"),
    logKeepDays: num("LOG_KEEP_DAYS", 14, 0),
    auto: {
      queueDoctor: bool("AUTO_QUEUE_DOCTOR", true),
      badFiles: bool("AUTO_BAD_FILES", true),
      missingSearch: bool("AUTO_MISSING_SEARCH", true),
      healthWatch: bool("AUTO_HEALTH_WATCH", true),
      stallHours: num("AUTO_STALL_HOURS", 6, 1),
      maxTries: num("AUTO_MAX_TRIES", 3, 1),
      aiFallback: bool("AUTO_AI_FALLBACK", true),
      languages: env("AUTO_GOOD_LANGUAGES") === undefined ? ["English"] : list("AUTO_GOOD_LANGUAGES"),
      missingHours: num("AUTO_MISSING_HOURS", 6, 1),
      missingPerRun: num("AUTO_MISSING_PER_RUN", 25, 1),
      diskMinGb: num("AUTO_DISK_MIN_GB", 50, 0),
    },
    plexTvUrl: url("PLEX_TV_URL") ?? "https://plex.tv",
    promoteSecret: env("PROMOTE_SECRET"),
  };

  if (!cfg.http.webhookSecret) {
    log.warn("config: WEBHOOK_SECRET is not set; /webhook/* accepts unauthenticated POSTs from anything that can reach the port.");
  }
  return cfg;
}
