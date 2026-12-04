/**
 * /notify: how each person gets their updates (request ready, download stuck,
 * redownload done…): Discord DMs, email, phone push (ntfy), or all of them.
 * /admin alerts: where admin alerts go, with a test.
 * Works the same from the website (the bot's commands are tools there).
 */
import { randomBytes } from "node:crypto";
import { EmbedBuilder, MessageFlags, type ChatInputCommandInteraction } from "discord.js";
import { Colors } from "../core/discord.js";
import type { AppContext, ModuleFactory } from "../core/module.js";
import { isWebUser } from "../core/people.js";
import { EMAIL_RE, getOutbox, TOPIC_RE, type Outbox, type Via } from "../notify/outbox.js";
import { ADMIN } from "./parents.js";

const VIA_LABEL: Record<Via, string> = { discord: "Discord DMs", email: "Email", push: "Phone push", all: "Everywhere you've set up" };

export function notifySettings(ctx: AppContext): ReturnType<ModuleFactory> {
  // Nothing to choose between until email or phone push is set up.
  if (!ctx.cfg.email && !ctx.cfg.ntfy) return null;
  const outbox = () => getOutbox();
  const discordOn = Boolean(ctx.cfg.discordToken);

  function summary(o: Outbox, userId: string): EmbedBuilder {
    const p = o.prefs(userId);
    const via = o.viaFor(userId);
    const email = o.emailFor(userId);
    const lines = [
      `**Updates go to:** ${VIA_LABEL[via]}`,
      `**Email:** ${email ? `${email}${p.email ? "" : " (from your website account)"}` : "not set"}${o.emailOn ? "" : " · email isn't set up on this server"}`,
      `**Phone push:** ${p.push ? `topic \`${p.push}\` on ${o.ntfyServer}` : "not set"}${o.pushOn ? "" : " · phone push isn't set up on this server"}`,
    ];
    const tips: string[] = [];
    if (p.push && o.pushOn)
      tips.push(
        `📱 To get pushes: install the **ntfy** app, tap **+**, and subscribe to \`${p.push}\`${o.ntfyServer && !/\/\/ntfy\.sh$/.test(o.ntfyServer) ? ` with "Use another server" set to ${o.ntfyServer}` : ""}.`,
      );
    if (via !== "discord" && !email && !p.push) tips.push("⚠️ Nothing's set up for that yet, so you'd miss updates. Add an `email` or `push_topic: new`.");
    if (via === "discord")
      tips.push(`If your Discord DMs are closed, updates fall back to ${p.push ? "phone push" : email ? "email" : "nothing (add an email or push topic)"}.`);
    return new EmbedBuilder()
      .setColor(Colors.info)
      .setTitle("🔔 Your notifications")
      .setDescription([...lines, "", ...tips].join("\n"))
      .setFooter({ text: "Change with /notify send_to, email, push_topic · test: True sends a test" });
  }

  async function onNotify(i: ChatInputCommandInteraction) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const o = outbox();
    if (!o || (!o.emailOn && !o.pushOn)) {
      return void (await i.editReply({
        content:
          "Updates come by Discord DM here: email and phone push aren't set up on this server yet. (An admin can add them: see the README's Notifications section.)",
      }));
    }
    const me = i.user.id;
    const notes: string[] = [];
    const via = i.options.getString("send_to") as Via | null;
    const email = i.options.getString("email")?.trim();
    const topic = i.options.getString("push_topic")?.trim();
    const change: Parameters<Outbox["setPrefs"]>[1] = {};

    if (email !== undefined) {
      if (/^(none|off|remove|clear|-)$/i.test(email)) {
        change.email = undefined;
        notes.push("Removed your email.");
      } else if (EMAIL_RE.test(email) && email.length <= 254) {
        change.email = email;
        notes.push(`Email set to ${email}.`);
      } else return void (await i.editReply({ content: `"${email}" doesn't look like an email address.` }));
    }
    if (topic !== undefined) {
      if (/^(none|off|remove|clear|-)$/i.test(topic)) {
        change.push = undefined;
        notes.push("Removed your phone push topic.");
      } else if (/^(new|make|create|yes)$/i.test(topic)) {
        change.push = `mh-${randomBytes(9)
          .toString("base64url")
          .replace(/[^A-Za-z0-9]/g, "x")}`;
        notes.push("Made you a private push topic (only someone who knows the name can read it).");
      } else if (TOPIC_RE.test(topic)) {
        change.push = topic;
        notes.push(`Push topic set to \`${topic}\`.`);
      } else return void (await i.editReply({ content: "A push topic is 4–64 letters, numbers, - or _. Or say `new` and I'll make a private one." }));
    }
    if (via) {
      if (via === "discord" && (isWebUser(me) || !discordOn))
        return void (await i.editReply({ content: "You don't have Discord DMs here, so pick email or phone push." }));
      if (via === "push" && !o.pushOn) return void (await i.editReply({ content: "Phone push isn't set up on this server. Pick email instead." }));
      if (via === "email" && !o.emailOn) return void (await i.editReply({ content: "Email isn't set up on this server. Pick phone push instead." }));
      change.via = via;
      notes.push(`Updates now go to: ${VIA_LABEL[via]}.`);
      // Picking push (or everything) without a topic: make one.
      if ((via === "push" || via === "all") && o.pushOn && !o.prefs(me).push && !change.push) {
        change.push = `mh-${randomBytes(9)
          .toString("base64url")
          .replace(/[^A-Za-z0-9]/g, "x")}`;
        notes.push("Made you a private push topic.");
      }
    }
    if (Object.keys(change).length) o.setPrefs(me, change);
    if (i.options.getBoolean("test")) {
      const done = await o.test(me);
      notes.push(done.length ? `🧪 Sent a test by ${done.join(" and ")}.` : "🧪 Couldn't send a test: there's no email or push topic to send it to yet.");
    }
    await i.editReply({ content: notes.join("\n") || undefined, embeds: [summary(o, me)] });
  }

  async function onAlerts(i: ChatInputCommandInteraction) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const o = outbox();
    const where = o?.adminChannels ?? [];
    const { emailLevel, pushLevel, digestMinutes } = ctx.cfg.alerts;
    const lines = [
      `**Discord:** ${ctx.cfg.channels.admin || ctx.cfg.channels.redownloadLog ? "the admin / log channel" : discordOn ? "no admin channel set (`/setup channels`)" : "off (running without Discord)"}`,
      ...(where.length ? where.map((w) => `**Also:** ${w}`) : ["**Email / push:** not set up (see SMTP_* / ADMIN_EMAIL and NTFY_* in the README)."]),
      `-# Email gets ${emailLevel === "info" ? "everything" : `${emailLevel} and up`}, gathered every ${digestMinutes || "0"} min · push gets ${pushLevel} and up · anything waiting for your OK goes out at once.`,
    ];
    if (i.options.getBoolean("test") && o) {
      const done = await o.test();
      lines.push(done.length ? `🧪 Sent a test by ${done.join(" and ")}.` : "🧪 Nothing to send a test to.");
    }
    await i.editReply({ embeds: [new EmbedBuilder().setColor(Colors.info).setTitle("📣 Admin alerts").setDescription(lines.join("\n"))] });
  }

  const choices = [
    ...(discordOn ? [{ name: "Discord DMs", value: "discord" }] : []),
    { name: "Email", value: "email" },
    { name: "Phone push (ntfy app)", value: "push" },
    { name: "Everywhere I've set up", value: "all" },
  ];

  return {
    name: "notify",
    commands: [
      {
        name: "notify",
        description: "Choose how you get updates: Discord, email or phone push",
        build: (b) =>
          b
            .addStringOption((o) =>
              o
                .setName("send_to")
                .setDescription("Where your updates go")
                .addChoices(...choices),
            )
            .addStringOption((o) => o.setName("email").setDescription('Your email address ("none" removes it)').setMaxLength(254))
            .addStringOption((o) =>
              o.setName("push_topic").setDescription('An ntfy topic to push to, or "new" for a private one ("none" removes it)').setMaxLength(64),
            )
            .addBooleanOption((o) => o.setName("test").setDescription("Send yourself a test")),
        execute: onNotify,
      },
    ],
    subcommands: [
      {
        ...ADMIN,
        name: "alerts",
        description: "Where admin alerts go (Discord, email, phone push), with a test",
        build: (b) => b.addBooleanOption((o) => o.setName("test").setDescription("Send a test alert")),
        execute: onAlerts,
      },
    ],
  };
}
