/**
 * The automations: the queue doctor, the bad-file check, the missing-episode
 * filler and the health watch (see src/auto/). They fix what's safe on their
 * own and then say what they did (Discord log channel, email, phone push);
 * anything that deletes a file waits for an admin's OK.
 *
 *   /admin auto status|on|off|run|approvals
 *   Discord buttons and website cards: auto:yes|no:<id>
 *   Signed links in email / push:      GET|POST /auto/approve/<id>
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  type ChatInputCommandInteraction,
  type MessageComponentInteraction,
  type SendableChannels,
} from "discord.js";
import type { Request, Response } from "express";
import { Colors, truncate, ts, sendableChannel } from "../core/discord.js";
import { log } from "../core/logger.js";
import type { AppContext, BotModule, ModuleFactory, SubcommandDef } from "../core/module.js";
import { escapeHtml as esc, sizeLabel as gb } from "../core/util.js";
import { alertAdmins, getOutbox, type AlertLevel } from "../notify/outbox.js";
import { arrApps, video, type ArrApp } from "../auto/arr.js";
import { Approvals, type Approval } from "../auto/approvals.js";
import { BadFileCheck, badFileFor, replaceFile, type BadFile } from "../auto/badFiles.js";
import { parseVerdict, secondOpinion } from "../auto/aiJobs.js";
import { HealthWatch } from "../auto/health.js";
import { MissingFiller } from "../auto/missingFiller.js";
import { CleanuparrWatch } from "../auto/cleanuparrWatch.js";
import { QueueDoctor } from "../auto/queueDoctor.js";
import { AutoRunner, type AutoJob, type AutoKey, type Report } from "../auto/runner.js";
import { ADMIN } from "./parents.js";
import { logChannelOf } from "../config.js";

const MIN = 60_000;
const ICON: Record<AlertLevel, string> = { info: "ℹ️", ok: "✅", warn: "⚠️", error: "🚨", action: "✋" };
const COLOR: Record<AlertLevel, number> = { info: Colors.info, ok: Colors.ok, warn: Colors.warn, error: Colors.bad, action: Colors.warn };

export function automations(ctx: AppContext): ReturnType<ModuleFactory> {
  const { cfg, store, client } = ctx;
  const apps = arrApps(cfg);
  if (!apps.length && !cfg.plex) return null;
  const vids = video(apps);
  const approvals = new Approvals(store);
  const appFor = (key: string): ArrApp | undefined => apps.find((a) => a.key === key);
  const discordOn = () => Boolean(cfg.discordToken) && client.isReady();
  const logChannel = () => logChannelOf(cfg);
  const askChannel = () => cfg.channels.admin ?? cfg.channels.redownloadLog;

  const channel = (id: string | undefined): Promise<SendableChannels | undefined> => (discordOn() ? sendableChannel(client, id) : Promise.resolve(undefined));

  // ---- reports ------------------------------------------------------------------------------

  async function report(job: Pick<AutoJob, "name">, r: Report) {
    const ch = await channel(logChannel());
    const text = r.lines.join("\n");
    if (ch) {
      await ch
        .send({
          embeds: [
            new EmbedBuilder()
              .setColor(COLOR[r.level])
              .setTitle(truncate(`${ICON[r.level]} ${job.name}: ${r.title}`, 256))
              .setDescription(truncate(text, 4000)),
          ],
          allowedMentions: { parse: [] },
        })
        .catch((err) => log.warn(`auto: couldn't post the ${job.name} report: ${(err as Error).message}`));
    }
    alertAdmins({ level: r.level, title: `${job.name}: ${r.title}`, text, source: job.name });
  }

  // ---- approvals ----------------------------------------------------------------------------

  const stateLine = (a: Approval) =>
    a.state === "pending"
      ? "Waiting for an admin's OK. Nothing's deleted until then."
      : a.state === "declined"
        ? `Kept it (${a.decidedBy ?? "an admin"}).`
        : a.state === "approved"
          ? `Replacing it now (${a.decidedBy ?? "an admin"} said yes)…`
          : `${a.state === "done" ? "✅" : "⚠️"} ${a.result ?? ""} (${a.decidedBy ?? "an admin"})`;

  function approvalEmbed(a: Approval) {
    const f = a.file;
    return new EmbedBuilder()
      .setColor(a.state === "pending" ? Colors.warn : a.state === "failed" ? Colors.bad : a.state === "declined" ? Colors.muted : Colors.ok)
      .setTitle(truncate(`${a.state === "pending" ? "✋ Replace a bad file? " : "🚩 Bad file: "}${f.label}`, 256))
      .setDescription(truncate([...f.problems.map((p) => `• ${p[0]!.toUpperCase()}${p.slice(1)}`), "", `**${stateLine(a)}**`].join("\n"), 4000))
      .addFields(
        { name: "File", value: truncate(f.release || "(no release name)", 1000) },
        { name: "Size", value: gb(f.size), inline: true },
        { name: "In", value: f.app === "radarr" ? "Radarr" : "Sonarr", inline: true },
      )
      .setFooter({ text: "Replace: blocklists this release, deletes the file and searches for a better copy." });
  }

  const buttons = (a: Approval, list = false) =>
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`auto:yes:${a.id}${list ? ":l" : ""}`)
        .setLabel(list ? `Replace: ${truncate(a.file.label, 60)}` : "Replace it")
        .setStyle(ButtonStyle.Danger)
        .setEmoji("♻️"),
      new ButtonBuilder()
        .setCustomId(`auto:no:${a.id}${list ? ":l" : ""}`)
        .setLabel(list ? "Keep" : "Keep it")
        .setStyle(ButtonStyle.Secondary),
    );

  const approvalPayload = (a: Approval) => ({ content: "", embeds: [approvalEmbed(a)], components: a.state === "pending" ? [buttons(a)] : [] });

  function listPayload(note?: string) {
    const open = approvals.pending().slice(0, 5);
    const more = approvals.pending().length - open.length;
    if (!open.length) return { content: `${note ? `${note}\n` : ""}Nothing's waiting for your OK. 👍`, embeds: [], components: [] };
    return {
      content: `${note ? `${note}\n` : ""}✋ **${approvals.pending().length} waiting for your OK**${more ? ` (showing 5)` : ""}:`,
      embeds: open.map((a) => approvalEmbed(a)),
      components: open.map((a) => buttons(a, true)),
    };
  }

  /** Adds a flagged file (once) and asks the admins everywhere. */
  /**
   * Adds a flagged file (once) and asks the admins everywhere. Unless `checked` (the AI or an
   * admin already looked), the AI helper gives a second opinion first and can clear it.
   */
  async function flag(f: BadFile, opts: { checked?: boolean } = {}): Promise<"new" | "known" | "cleared"> {
    if (approvals.forFile(f)) return "known";
    const ai = opts.checked ? undefined : ctx.hooks?.aiTask;
    if (ai) {
      const out = await ai({
        key: `auto:check:${f.app}:${f.fileId}`,
        label: f.label,
        by: "the bad-file check",
        text: secondOpinion({ label: f.label, ref: f.ref, problems: f.problems, release: f.release, size: gb(f.size) }),
      }).catch(() => undefined);
      const verdict = parseVerdict(out?.text);
      if (verdict?.fine) {
        log.info(`auto: the AI cleared ${f.label} (${f.problems.join("; ")}): ${verdict.why}`);
        const text = `The bad-file check flagged it (${f.problems.join("; ")}), but the AI helper had a look and says it's fine: ${verdict.why}`;
        const ch = await channel(logChannel());
        await ch?.send({ content: truncate(`🤖 **${f.label}**: ${text}`, 2000), allowedMentions: { parse: [] } }).catch(() => undefined);
        alertAdmins({ level: "info", title: `Not a bad file after all: ${f.label}`, text, source: "bad-file check" });
        return "cleared";
      }
      if (verdict?.why) f = { ...f, problems: [...f.problems, `the AI helper agrees: ${verdict.why}`] };
    }
    const a = approvals.create(f);
    const ch = await channel(askChannel());
    if (ch) {
      const msg = await ch.send({ ...approvalPayload(a), allowedMentions: { parse: [] } }).catch(() => undefined);
      if (msg) {
        a.post = { channelId: msg.channelId, messageId: msg.id };
        approvals.save(a);
      }
    }
    const base = cfg.publicUrl;
    alertAdmins({
      level: "action",
      title: `Replace a bad file? ${f.label}`,
      text: `${f.problems.map((p) => `• ${p}`).join("\n")}\n\nFile: ${f.release ?? "?"} (${gb(f.size)})\nReplacing it blocklists this release, deletes the file and searches for a better copy.${base ? "" : "\nSay yes or no with /admin auto approvals (Discord or the website)."}`,
      key: `approval:${a.id}`,
      source: "bad-file check",
      actions: base
        ? [
            { label: "Replace it", url: approvals.link(base, a.id, "yes"), post: true },
            { label: "Keep it", url: approvals.link(base, a.id, "no"), post: true },
          ]
        : undefined,
    });
    return "new";
  }

  /** Someone said yes or no (from anywhere). Returns the approval as it ends up. */
  async function decide(id: string, yes: boolean, by: string): Promise<Approval | string> {
    const a = approvals.take(id, yes, by);
    if (!a) {
      const now = approvals.get(id);
      return now ? `That one's already been decided: ${stateLine(now)}` : "I can't find that one any more.";
    }
    if (yes) {
      const app = appFor(a.file.app);
      try {
        if (!app) throw new Error(`${a.file.app} isn't set up any more`);
        a.result = await replaceFile(app, a.file);
        a.state = "done";
        log.info(`auto: replaced ${a.file.label} (approved by ${by})`);
      } catch (err) {
        a.result = `Couldn't replace it: ${(err as Error).message.slice(0, 200)}`;
        a.state = "failed";
        log.warn(`auto: replacing ${a.file.label} failed: ${(err as Error).message}`);
      }
      approvals.save(a);
      alertAdmins({
        level: a.state === "done" ? "ok" : "warn",
        title: `${a.state === "done" ? "Replaced" : "Couldn't replace"}: ${a.file.label}`,
        text: `${a.result} (${by})`,
        source: "bad-file check",
      });
    } else {
      a.result = "Kept it.";
      approvals.save(a);
    }
    // Update the Discord post wherever it was decided.
    if (a.post) {
      const ch = await channel(a.post.channelId);
      const msg = ch ? await ch.messages.fetch(a.post.messageId).catch(() => undefined) : undefined;
      await msg?.edit(approvalPayload(a)).catch(() => undefined);
    }
    return a;
  }

  async function onButton(i: MessageComponentInteraction) {
    const [, act, id, list] = i.customId.split(":");
    if (!ctx.access.isAdmin(i)) return void (await i.reply({ content: "Only admins can decide that.", flags: MessageFlags.Ephemeral }));
    if (act !== "yes" && act !== "no") return;
    await i.deferUpdate();
    const who = i.user.displayName ?? i.user.username;
    const out = await decide(id!, act === "yes", who);
    if (list) {
      const note =
        typeof out === "string"
          ? out
          : `${out.state === "declined" ? "👍 Kept" : out.state === "done" ? "♻️ Replaced" : "⚠️ Couldn't replace"} **${out.file.label}**${out.state === "failed" ? `: ${out.result}` : ""}.`;
      return void (await i.editReply(listPayload(note)));
    }
    if (typeof out === "string") return void (await i.followUp({ content: out, flags: MessageFlags.Ephemeral }).catch(() => undefined));
    await i.editReply(approvalPayload(out));
  }

  // ---- signed links (email / push) ----------------------------------------------------------

  function page(res: Response, status: number, title: string, body: string) {
    res
      .status(status)
      .type("html")
      .set("Cache-Control", "no-store")
      .set("X-Robots-Tag", "noindex")
      .send(
        `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><body style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:520px;margin:40px auto;padding:0 16px;color:#111827;line-height:1.5"><h2>${esc(title)}</h2>${body}</body>`,
      );
  }

  async function onLink(req: Request, res: Response) {
    const id = String(req.params.id ?? "");
    const { act = "", exp = "", sig = "" } = req.query as Record<string, string>;
    const ok = approvals.verify(id, String(act), String(exp), String(sig));
    const wantsHtml = req.method === "GET" || String(req.headers.accept ?? "").includes("text/html");
    if (ok !== "ok") {
      const msg = ok === "expired" ? "This link has expired. Use /admin auto approvals on Discord or the website instead." : "This link isn't valid.";
      return wantsHtml ? page(res, 403, "Can't do that", `<p>${esc(msg)}</p>`) : void res.status(403).type("text").send(msg);
    }
    const a = approvals.get(id);
    if (!a) return wantsHtml ? page(res, 404, "Not found", "<p>I can't find that one any more.</p>") : void res.status(404).type("text").send("Not found.");
    const yes = act === "yes";
    if (req.method === "GET") {
      // Mail scanners open links: GET only shows what would happen; the button does it.
      if (a.state !== "pending") return page(res, 200, a.file.label, `<p>${esc(stateLine(a))}</p>`);
      return page(
        res,
        200,
        `${yes ? "Replace" : "Keep"} ${a.file.label}?`,
        `<ul>${a.file.problems.map((p) => `<li>${esc(p)}</li>`).join("")}</ul><p style="color:#6b7280">${esc(a.file.release ?? "")}</p><form method="post"><button style="font-size:16px;padding:10px 18px;border-radius:8px;border:none;background:${yes ? "#dc2626" : "#374151"};color:#fff;font-weight:600">${yes ? "♻️ Yes, replace it" : "Keep it"}</button></form>${yes ? '<p style="color:#6b7280;font-size:14px">This blocklists the release, deletes the file and searches for a better copy.</p>' : ""}`,
      );
    }
    const out = await decide(id, yes, "an email / push link");
    const text = typeof out === "string" ? out : out.state === "declined" ? `Kept ${out.file.label}.` : `${out.file.label}: ${out.result ?? ""}`;
    return wantsHtml ? page(res, 200, "Done", `<p>${esc(text)}</p>`) : void res.status(200).type("text").send(text);
  }

  // ---- the jobs -----------------------------------------------------------------------------

  const noVideo = vids.length ? undefined : "needs Radarr or Sonarr with an API key";
  const doctor = new QueueDoctor({
    apps,
    store,
    stallHours: cfg.auto.stallHours,
    maxTries: cfg.auto.maxTries,
    aiFix: () => ctx.hooks?.queueFixer,
    aiTask: () => ctx.hooks?.aiTask,
  });
  const badFiles = new BadFileCheck({ apps, store, languages: cfg.auto.languages, flag: (f) => flag(f) });
  const filler = new MissingFiller({ apps: vids, store, perRun: cfg.auto.missingPerRun, aiTask: () => ctx.hooks?.aiTask });

  // The AI's flag_bad_file tool (admins, and /report triage): asks the admins straight away.
  if (vids.length) {
    (ctx.hooks ??= {}).flagBadFile = async (job) => {
      const f = await badFileFor(apps, job.ref, job.season, job.episode, job.reason);
      const out = await flag(f, { checked: true });
      return out === "known"
        ? `${f.label} is already waiting for an admin's OK to replace it.`
        : `Asked the admins to OK replacing ${f.label} (${job.reason}). Nothing is deleted until one says yes.`;
    };
  }
  // Cleanuparr's strikes and removals (POST /webhook/cleanuparr): it fixes the queue, the bot
  // tells requesters and steps in when a title keeps failing. Not a scheduled job: it runs on events.
  const cleanuparr = vids.length
    ? new CleanuparrWatch({
        apps,
        store,
        maxTries: cfg.auto.maxTries,
        aiTask: () => ctx.hooks?.aiTask,
        onReplacing: (match, label) => ctx.bus.emit("download-replacing", { match, label }),
      })
    : undefined;
  const health = new HealthWatch({ apps, plex: cfg.plex, store, diskMinGb: cfg.auto.diskMinGb });
  const jobs: AutoJob[] = [
    {
      key: "queue",
      name: "Queue doctor",
      blurb: "fixes failed, stalled and blocked downloads anywhere in the queue",
      everyMs: 10 * MIN,
      defaultOn: cfg.auto.queueDoctor,
      missing: noVideo,
      firstMs: 2 * MIN,
      run: (manual) => doctor.run(manual),
    },
    {
      key: "badfiles",
      name: "Bad-file check",
      blurb: "flags camera copies, cut-off files and wrong-language audio after import (asks before replacing)",
      everyMs: 30 * MIN,
      defaultOn: cfg.auto.badFiles,
      missing: noVideo,
      firstMs: 4 * MIN,
      run: () => badFiles.run(),
    },
    {
      key: "missing",
      name: "Missing search",
      blurb: `searches for aired episodes and released movies that never downloaded (backs off, ${cfg.auto.missingPerRun} per run)`,
      everyMs: cfg.auto.missingHours * 60 * MIN,
      defaultOn: cfg.auto.missingSearch,
      missing: noVideo,
      firstMs: 10 * MIN,
      run: (manual) => filler.run(manual),
    },
    {
      key: "health",
      name: "Health watch",
      blurb: "watches the apps' own warnings, disk space and Plex remote access; re-tests indexers and download clients",
      everyMs: 5 * MIN,
      defaultOn: cfg.auto.healthWatch,
      missing: apps.length || cfg.plex ? undefined : "needs Radarr, Sonarr, Lidarr or Plex",
      firstMs: 90_000,
      run: () => health.run(),
    },
  ];
  const runner = new AutoRunner(jobs, store, report);

  // ---- /admin auto --------------------------------------------------------------------------

  const which = (b: { addStringOption: (fn: (o: any) => any) => any }) =>
    b.addStringOption((o) =>
      o
        .setName("which")
        .setDescription("Which automation")
        .setRequired(true)
        .addChoices(...jobs.map((j) => ({ name: j.name, value: j.key }))),
    );

  function statusEmbed() {
    const lines = runner.status().map((s) => {
      const state = s.missing ? `⚪ off (${s.missing})` : s.on ? "🟢 on" : "⚫ off";
      const last = s.lastRun
        ? ` · last run ${discordOn() ? ts(s.lastRun) : new Date(s.lastRun).toISOString().slice(0, 16).replace("T", " ")}: ${s.error ? `⚠️ ${s.error}` : (s.summary ?? "")}`
        : "";
      return `**${s.name}** ${state}\n-# ${s.blurb}${last}`;
    });
    const pending = approvals.pending().length;
    const where = getOutbox()?.adminChannels ?? [];
    return new EmbedBuilder()
      .setColor(Colors.info)
      .setTitle("🤖 Automations")
      .setDescription(
        [
          ...lines,
          "",
          pending ? `✋ **${pending} waiting for your OK**: \`/admin auto approvals\`` : "Nothing's waiting for your OK.",
          `Reports go to ${[logChannel() && cfg.discordToken ? "the Discord log channel" : undefined, ...where].filter(Boolean).join(", ") || "the container log only (set an admin channel, email or ntfy)"}.`,
        ].join("\n"),
      );
  }

  const G = { name: "auto", description: "Automations: queue doctor, bad files, missing search, health watch" };
  const subcommands: SubcommandDef[] = [
    {
      ...ADMIN,
      group: G,
      name: "status",
      description: "What each automation does, whether it's on, and its last run",
      execute: async (i) => void (await i.reply({ embeds: [statusEmbed()], flags: MessageFlags.Ephemeral })),
    },
    ...(["on", "off"] as const).map((onOff): SubcommandDef => ({
      ...ADMIN,
      group: G,
      name: onOff,
      description: onOff === "on" ? "Switch an automation on" : "Switch an automation off",
      build: (b) => which(b),
      execute: async (i: ChatInputCommandInteraction) => {
        const key = i.options.getString("which", true) as AutoKey;
        const j = runner.job(key);
        if (!j) return void (await i.reply({ content: "I don't know that one.", flags: MessageFlags.Ephemeral }));
        if (j.missing) return void (await i.reply({ content: `${j.name} can't run here: it ${j.missing}.`, flags: MessageFlags.Ephemeral }));
        runner.setOn(key, onOff === "on");
        log.info(`auto: ${i.user.id} switched ${j.name} ${onOff}`);
        await i.reply({ content: `${onOff === "on" ? "🟢" : "⚫"} **${j.name}** is ${onOff}.`, embeds: [statusEmbed()], flags: MessageFlags.Ephemeral });
      },
    })),
    {
      ...ADMIN,
      group: G,
      name: "run",
      description: "Run an automation now and see what it did",
      build: (b) => which(b),
      execute: async (i) => {
        const key = i.options.getString("which", true) as AutoKey;
        const j = runner.job(key);
        if (!j || j.missing)
          return void (await i.reply({ content: j ? `${j.name} can't run here: it ${j.missing}.` : "I don't know that one.", flags: MessageFlags.Ephemeral }));
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        const r = await runner.run(key, true);
        const last = runner.status().find((s) => s.key === key);
        if (last?.error && !r) return void (await i.editReply(`⚠️ ${j.name} failed: ${last.error}`));
        if (!r) return void (await i.editReply(`✅ ${j.name}: nothing to do right now.`));
        await i.editReply({
          embeds: [
            new EmbedBuilder()
              .setColor(COLOR[r.level])
              .setTitle(truncate(`${ICON[r.level]} ${j.name}: ${r.title}`, 256))
              .setDescription(truncate(r.lines.join("\n") || r.summary || "Nothing to report.", 4000)),
          ],
        });
      },
    },
    {
      ...ADMIN,
      group: G,
      name: "approvals",
      description: "Bad files waiting for your OK to replace",
      execute: async (i) => void (await i.reply({ ...listPayload(), flags: MessageFlags.Ephemeral })),
    },
  ];

  const mod: BotModule & { runner: AutoRunner; approvals: Approvals; decide: typeof decide; flag: typeof flag } = {
    name: "automations",
    runner,
    approvals,
    decide,
    flag,
    subcommands,
    components: { auto: onButton },
    routes: (router) => {
      const handle = (req: Request, res: Response) =>
        onLink(req, res).catch((err) => {
          log.warn(`auto: approve link failed: ${(err as Error).message}`);
          if (!res.headersSent) res.status(500).type("text").send("Something went wrong. Try /admin auto approvals instead.");
        });
      router.get("/auto/approve/:id", handle);
      router.post("/auto/approve/:id", handle);
    },
    startCore: () => {
      runner.start();
      // The apps' own health webhooks: the health watch reports those (patiently, without the
      // flapping), so they don't also go out on their own; it just checks again soon.
      ctx.notifier.addAlertFilter((ev) => {
        if (!runner.isOn("health") || !/^(radarr|sonarr|lidarr):health(ok)?:/.test(ev.dedupeKey)) return false;
        runner.soon("health", 60_000);
        return true;
      });
      // A new file was imported: check it soon rather than at the next sweep.
      ctx.notifier.subscribe((ev) => {
        if (ev.type === "media" && (ev.source === "radarr" || ev.source === "sonarr")) runner.soon("badfiles");
        if (ev.type === "cleanuparr" && cleanuparr)
          void cleanuparr
            .handle(ev)
            .then((r) => (r && r.lines.length ? report({ name: "Cleanuparr" }, r) : undefined))
            .catch((err) => log.warn(`auto: couldn't act on a Cleanuparr event: ${(err as Error).message}`));
      });
      if (cleanuparr?.lastEventAt() && runner.isOn("queue"))
        log.warn("auto: Cleanuparr is sending events and the queue doctor is on too: both will act on the same downloads. Set AUTO_QUEUE_DOCTOR=false.");
      const on = runner
        .status()
        .filter((s) => s.on)
        .map((s) => s.name.toLowerCase());
      log.info(
        `auto: ${on.length ? on.join(", ") : "no automations"} on${approvals.pending().length ? ` · ${approvals.pending().length} waiting for an admin's OK` : ""}`,
      );
    },
    stop: () => runner.stop(),
  };
  return mod;
}
