/**
 * The admin page: http://<bot>:8787/admin, behind ADMIN_PASSWORD (off without
 * one). What the bot is doing (Discord, the AI side, services, automations,
 * approvals), its logs live, and the switches that apply straight away, plus
 * which features are on and why the rest aren't (switching a feature off
 * applies from the next start).
 *
 * Sign-in: the password gives a signed cookie for 30 days. Nothing about the
 * session is stored; changing ADMIN_PASSWORD signs everyone out. Wrong
 * passwords are limited per address. Every change needs a header a browser
 * only sends from the page itself.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import type { Request, Response } from "express";
import type { Config } from "../config.js";
import { logAreas, log, onLog, recentLogs, type Level } from "../core/logger.js";
import type { AppContext, BotModule } from "../core/module.js";
import type { Registry } from "../core/registry.js";
import { TtlCache } from "../core/ttlCache.js";
import { sizeLabel } from "../core/util.js";
import { healthTargets } from "../services/index.js";
import { announcementsOn, setAnnouncements } from "../notify/announce.js";
import { getOutbox } from "../notify/outbox.js";
import { loadSettings, saveSettings } from "../redownload/policy.js";
import type { Approvals, Approval } from "../auto/approvals.js";
import type { AutoKey, AutoRunner } from "../auto/runner.js";
import { adminHtml, loginHtml } from "../admin/page.js";
import { DISABLED_KV } from "./index.js";

export interface ModuleState {
  name: string;
  label: string;
  on: boolean;
  why?: string;
}

export interface AdminDeps {
  modules: BotModule[];
  moduleStates: ModuleState[];
  registry: () => Registry | undefined;
  startedAt: number;
}

const COOKIE = "mh_admin";
const SESSION_DAYS = 30;
const SECRET_KV = "admin.cookieSecret";
const SUGGESTIONS_KV = "suggestions.settings";
const WEB_ACCESS_KV = "ai.webAccess";
/** Wrong passwords allowed per address per 15 minutes. */
const MAX_FAILS = 5;

interface Toggle {
  key: string;
  group: string;
  label: string;
  help?: string;
  value: boolean | string;
  options?: Array<{ value: string; label: string }>;
}

type AutoModule = BotModule & { runner: AutoRunner; approvals: Approvals; decide: (id: string, yes: boolean, by: string) => Promise<Approval | string> };

export function adminPage(ctx: AppContext, d: AdminDeps): BotModule | null {
  const { cfg, store, client, services } = ctx;
  const password = cfg.adminPassword;
  const serverName = () => cfg.serverName ?? client.guilds.cache.get(cfg.guildId)?.name ?? "MediaHub";
  const fails = new TtlCache<string, number>(15 * 60_000, 1000);
  const health = new TtlCache<string, ServiceHealth[]>(30_000, 1);
  const isOn = (name: string) => d.moduleStates.some((m) => m.name === name && m.on);
  const auto = () => d.modules.find((m) => m.name === "automations") as AutoModule | undefined;
  const version = (() => {
    try {
      return JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version as string;
    } catch {
      return "?";
    }
  })();

  // ---- sign-in -------------------------------------------------------------------------------

  const secret = () => {
    let s = store.kvGet<string>(SECRET_KV);
    if (!s) store.kvSet(SECRET_KV, (s = randomBytes(32).toString("hex")));
    return s;
  };
  // Changing the password changes every signature, which signs everyone out.
  const sign = (exp: number) =>
    createHmac("sha256", secret())
      .update(
        `${exp}.${createHash("sha256")
          .update(password ?? "")
          .digest("hex")}`,
      )
      .digest("base64url");
  const cookieOf = (req: Request) => {
    for (const part of String(req.headers.cookie ?? "").split(";")) {
      const [k, ...v] = part.trim().split("=");
      if (k === COOKIE) return v.join("=");
    }
    return undefined;
  };
  const signedIn = (req: Request) => {
    const c = cookieOf(req);
    if (!password || !c) return false;
    const [exp, sig] = c.split(".");
    if (!exp || !sig || Number(exp) * 1000 < Date.now()) return false;
    const want = Buffer.from(sign(Number(exp)));
    const got = Buffer.from(sig);
    return want.length === got.length && timingSafeEqual(want, got);
  };
  const secure = (req: Request) => req.secure || String(req.headers["x-forwarded-proto"] ?? "").startsWith("https");
  const addressOf = (req: Request) =>
    String(req.headers["x-forwarded-for"] ?? "")
      .split(",")[0]
      ?.trim() ||
    req.socket.remoteAddress ||
    "?";
  const samePassword = (given: string) => {
    const a = createHash("sha256").update(given).digest();
    const b = createHash("sha256")
      .update(password ?? "")
      .digest();
    return timingSafeEqual(a, b);
  };
  const body = (req: Request): Record<string, unknown> => {
    if (typeof req.body === "object" && req.body) return req.body as Record<string, unknown>;
    try {
      return JSON.parse(String(req.body || "{}"));
    } catch {
      return {};
    }
  };
  const page = (res: Response, html: string, status = 200) =>
    res
      .status(status)
      .type("html")
      .set("Cache-Control", "no-store")
      .set("X-Frame-Options", "DENY")
      .set("Referrer-Policy", "no-referrer")
      .set(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
      )
      .send(html);

  /** API calls: signed in, and changes only from the page itself (the header can't be sent cross-site without permission). */
  const guard =
    (fn: (req: Request, res: Response) => unknown, change = false) =>
    async (req: Request, res: Response) => {
      if (!password) return void res.status(404).json({ error: "The admin page is off (no ADMIN_PASSWORD)." });
      if (!signedIn(req)) return void res.status(401).json({ error: "Signed out." });
      if (change && req.headers["x-admin"] !== "1") return void res.status(403).json({ error: "Not from the admin page." });
      res.set("Cache-Control", "no-store");
      try {
        await fn(req, res);
      } catch (err) {
        log.warn(`admin: ${req.method} ${req.path} failed: ${(err as Error).message}`);
        if (!res.headersSent) res.status(500).json({ error: (err as Error).message });
      }
    };

  // ---- what's going on ----------------------------------------------------------------------

  interface ServiceHealth {
    key: string;
    name: string;
    ok: boolean;
    ms: number;
    error?: string;
  }
  async function serviceHealth(): Promise<ServiceHealth[]> {
    const cached = health.get("all");
    if (cached) return cached;
    const out = await Promise.all(
      healthTargets(services).map(async ({ key, client: c }) => {
        const t0 = Date.now();
        try {
          await c.health();
          return { key, name: c.name, ok: true, ms: Date.now() - t0 };
        } catch (err) {
          return { key, name: c.name, ok: false, ms: Date.now() - t0, error: (err as Error).message.slice(0, 160) };
        }
      }),
    );
    health.set("all", out);
    return out;
  }

  async function overview() {
    const reg = d.registry();
    const a = auto();
    const mem = process.memoryUsage();
    return {
      bot: { name: serverName(), version, node: process.version, startedAt: d.startedAt, memory: sizeLabel(mem.rss) },
      discord: cfg.discordToken
        ? {
            state: client.isReady() ? "connected" : "connecting",
            as: client.user?.tag,
            server: client.guilds.cache.get(cfg.guildId)?.name,
            commands: reg?.status,
            count: reg?.help.length,
          }
        : { state: "off" },
      ai: cfg.ai
        ? {
            url: cfg.ai.url,
            model: cfg.ai.model,
            website: cfg.ai.botToolsUrl ? "on" : "off",
            access: store.kvGet<{ who: string; group?: string }>(WEB_ACCESS_KV)?.who ?? (cfg.discordToken ? "linked" : "everyone"),
          }
        : undefined,
      services: await serviceHealth(),
      automations: a?.runner.status() ?? [],
      approvals: (a?.approvals.pending() ?? []).map((p) => ({
        id: p.id,
        label: p.file.label,
        problems: p.file.problems,
        release: p.file.release,
        size: sizeLabel(p.file.size),
        at: p.createdAt,
      })),
      alerts: [...(cfg.discordToken ? ["Discord"] : []), ...(getOutbox()?.adminChannels ?? [])],
      modules: { on: d.moduleStates.filter((m) => m.on).length, all: d.moduleStates.length },
    };
  }

  // ---- switches --------------------------------------------------------------------------------

  function toggles(): Toggle[] {
    const out: Toggle[] = [];
    const a = auto();
    for (const s of a?.runner.status() ?? []) {
      if (s.missing) continue;
      out.push({ key: `auto:${s.key}`, group: "Automations", label: s.name, help: s.blurb, value: s.on });
    }
    out.push({
      key: "announcements",
      group: "Discord",
      label: "New-content announcements",
      help: "Post what's new on Plex in the announcements channel",
      value: announcementsOn(store),
    });
    if (isOn("redownload")) {
      const r = loadSettings(store);
      out.push(
        { key: "redownload:paused", group: "Redownloads", label: "Paused", help: "Nobody can start a /redownload", value: Boolean(r.paused) },
        { key: "redownload:approvals", group: "Redownloads", label: "Approve first", help: "Each /redownload waits for an admin", value: r.approvals },
        {
          key: "redownload:requirePlex",
          group: "Redownloads",
          label: "Linked Plex account required",
          help: "Only members on your Plex share list",
          value: r.requirePlex,
        },
      );
    }
    if (isOn("suggestions")) {
      out.push({
        key: "suggestions:review",
        group: "Discord",
        label: "Review suggestions first",
        help: "An admin approves each /suggest before it's posted",
        value: Boolean(store.kvGet<{ review?: boolean }>(SUGGESTIONS_KV)?.review),
      });
    }
    if (isOn("aiHelper") && cfg.ai?.botToolsUrl) {
      const now = store.kvGet<{ who: string; group?: string }>(WEB_ACCESS_KV) ?? { who: cfg.discordToken ? "linked" : "everyone" };
      out.push({
        key: "web:access",
        group: "Website",
        label: "Who can use the bot on the website",
        value: now.who,
        options: [
          ...(cfg.discordToken ? [{ value: "linked", label: "Accounts linked to Discord" }] : []),
          { value: "everyone", label: "Everyone Open WebUI has let in" },
          ...(now.who === "group" ? [{ value: "group", label: `Open WebUI group "${now.group ?? "?"}"` }] : []),
        ],
      });
    }
    return out;
  }

  function setToggle(key: string, value: unknown): string {
    const on = value === true;
    if (key.startsWith("auto:")) {
      const a = auto();
      const job = a?.runner.job(key.slice(5));
      if (!a || !job || job.missing) throw new Error("That automation isn't available.");
      a.runner.setOn(job.key as AutoKey, on);
      return `${job.name} is ${on ? "on" : "off"}.`;
    }
    if (key === "announcements") {
      setAnnouncements(store, on);
      return `Announcements are ${on ? "on" : "off"}.`;
    }
    if (key.startsWith("redownload:")) {
      const r = loadSettings(store);
      const what = key.slice(11);
      if (what === "paused") r.paused = on ? { by: "the admin page", at: Date.now() } : undefined;
      else if (what === "approvals") r.approvals = on;
      else if (what === "requirePlex") r.requirePlex = on;
      else throw new Error("Unknown setting.");
      saveSettings(store, r);
      return "Saved.";
    }
    if (key === "suggestions:review") {
      store.kvSet(SUGGESTIONS_KV, { ...(store.kvGet<object>(SUGGESTIONS_KV) ?? {}), review: on });
      return `Suggestion review is ${on ? "on" : "off"}.`;
    }
    if (key === "web:access") {
      if (value !== "linked" && value !== "everyone" && value !== "group") throw new Error("Pick one of the choices.");
      if (value === "linked" && !cfg.discordToken) throw new Error("There's no Discord to link to.");
      const cur = store.kvGet<{ who: string; group?: string }>(WEB_ACCESS_KV) ?? {};
      store.kvSet(WEB_ACCESS_KV, { ...cur, who: value });
      return "Saved.";
    }
    throw new Error("Unknown setting.");
  }

  /** The settings in use, with anything secret masked. */
  function configView(): Record<string, unknown> {
    const mask = (k: string, v: unknown): unknown => {
      if (v && typeof v === "object" && !Array.isArray(v)) return Object.fromEntries(Object.entries(v).map(([kk, vv]) => [kk, mask(kk, vv)]));
      if (/token|key|password|secret/i.test(k) && v) return "••••••";
      return v;
    };
    const { dataDir: _d, ...rest } = cfg as Config & Record<string, unknown>;
    return mask("", rest) as Record<string, unknown>;
  }

  // ---- routes ------------------------------------------------------------------------------

  return {
    name: "adminPage",
    routes: (router) => {
      router.get("/admin", (req, res) => {
        if (!password) return page(res, loginHtml(serverName(), "off"), 404);
        if (!signedIn(req)) return page(res, loginHtml(serverName()));
        page(res, adminHtml(serverName()));
      });
      router.post("/admin/login", (req, res) => {
        if (!password) return void res.status(404).json({ error: "The admin page is off." });
        const who = addressOf(req);
        const n = fails.get(who) ?? 0;
        if (n >= MAX_FAILS) return void res.status(429).json({ error: "Too many wrong passwords. Try again in 15 minutes." });
        if (!samePassword(String(body(req).password ?? ""))) {
          fails.set(who, n + 1);
          log.warn(`admin: wrong password from ${who}`);
          return void res.status(401).json({ error: "That's not the password." });
        }
        fails.delete(who);
        const exp = Math.floor(Date.now() / 1000) + SESSION_DAYS * 86_400;
        res.set(
          "Set-Cookie",
          `${COOKIE}=${exp}.${sign(exp)}; Path=/admin; Max-Age=${SESSION_DAYS * 86_400}; HttpOnly; SameSite=Strict${secure(req) ? "; Secure" : ""}`,
        );
        log.info(`admin: signed in from ${who}`);
        res.json({ ok: true });
      });
      router.post("/admin/logout", (req, res) => {
        res.set("Set-Cookie", `${COOKIE}=; Path=/admin; Max-Age=0; HttpOnly; SameSite=Strict${secure(req) ? "; Secure" : ""}`);
        res.json({ ok: true });
      });

      router.get(
        "/admin/api/overview",
        guard(async (_req, res) => res.json(await overview())),
      );
      router.get(
        "/admin/api/logs",
        guard((req, res) => {
          const q = req.query as Record<string, string>;
          const level = ["debug", "info", "warn", "error"].includes(q.level ?? "") ? (q.level as Level) : undefined;
          res.json({
            entries: recentLogs({ after: q.after ? Number(q.after) : undefined, level, area: q.area || undefined, q: q.q || undefined, limit: 1000 }),
            areas: logAreas(),
          });
        }),
      );
      router.get(
        "/admin/api/logs/stream",
        guard((req, res) => {
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" });
          res.write(": hello\n\n");
          const stop = onLog((e) => res.write(`data: ${JSON.stringify(e)}\n\n`));
          const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
          req.on("close", () => {
            stop();
            clearInterval(ping);
          });
        }),
      );
      router.get(
        "/admin/api/settings",
        guard((_req, res) =>
          res.json({ toggles: toggles(), modules: d.moduleStates, disabled: store.kvGet<string[]>(DISABLED_KV) ?? [], config: configView() }),
        ),
      );
      router.post(
        "/admin/api/toggle",
        guard((req, res) => {
          const b = body(req);
          const said = setToggle(String(b.key), b.value);
          log.info(`admin: ${String(b.key)} → ${JSON.stringify(b.value)}`);
          res.json({ ok: true, said });
        }, true),
      );
      router.post(
        "/admin/api/module",
        guard((req, res) => {
          const b = body(req);
          const name = String(b.name);
          if (!d.moduleStates.some((m) => m.name === name)) throw new Error("No such feature.");
          if (name === "adminPage") throw new Error("The admin page can't switch itself off.");
          const off = new Set(store.kvGet<string[]>(DISABLED_KV) ?? []);
          if (b.on === true) off.delete(name);
          else off.add(name);
          store.kvSet(DISABLED_KV, [...off]);
          log.info(`admin: feature ${name} switched ${b.on === true ? "on" : "off"} (from the next start)`);
          res.json({ ok: true, said: "Restart the container for this to take effect.", disabled: [...off] });
        }, true),
      );
      router.post(
        "/admin/api/approval",
        guard(async (req, res) => {
          const b = body(req);
          const a = auto();
          if (!a) throw new Error("The automations aren't running.");
          const out = await a.decide(String(b.id), b.yes === true, "the admin page");
          res.json({
            ok: true,
            said: typeof out === "string" ? out : out.state === "declined" ? `Kept ${out.file.label}.` : `${out.file.label}: ${out.result ?? ""}`,
          });
        }, true),
      );
      router.post(
        "/admin/api/run",
        guard(async (req, res) => {
          const a = auto();
          const key = String(body(req).key) as AutoKey;
          const job = a?.runner.job(key);
          if (!a || !job || job.missing) throw new Error("That automation isn't available.");
          const r = await a.runner.run(key, true);
          const last = a.runner.status().find((s) => s.key === key);
          res.json({ ok: true, said: r ? [r.title, ...r.lines].join("\n") : last?.error ? `Failed: ${last.error}` : "Nothing to do right now." });
        }, true),
      );
      router.post(
        "/admin/api/test-alerts",
        guard(async (_req, res) => {
          const done = (await getOutbox()?.test()) ?? [];
          res.json({ ok: true, said: done.length ? `Sent a test by ${done.join(" and ")}.` : "Email and phone push aren't set up for admins." });
        }, true),
      );
    },
    startCore: () => {
      if (password) log.info("admin: the admin page is on at /admin");
      else log.info("admin: set ADMIN_PASSWORD to turn on the admin page (/admin)");
    },
  };
}
