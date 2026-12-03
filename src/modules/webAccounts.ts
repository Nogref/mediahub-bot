/**
 * /admin web link|unlink|linked: tie Open WebUI website accounts to Discord
 * members by hand. A linked account gets that member's tools and powers when
 * chatting on the website; anyone else only gets look-ups.
 */
import { EmbedBuilder, MessageFlags, type AutocompleteInteraction, type ChatInputCommandInteraction } from "discord.js";
import { Colors, truncate } from "../core/discord.js";
import { log } from "../core/logger.js";
import type { SubcommandDef } from "../core/module.js";
import type { OpenWebUIClient } from "../services/openwebui.js";
import type { WebLinks } from "../ai/webLinks.js";
import { ADMIN } from "./parents.js";

const GROUP = { name: "web", description: "Website (Open WebUI) accounts for the AI helper" };

type Account = { id: string; name: string; email?: string; role?: string };
const label = (u: Account) => (u.email && u.email !== u.name ? `${u.name} (${u.email})` : u.name);

export function webAccountCommands(d: { owui: OpenWebUIClient; links: WebLinks }): SubcommandDef[] {
  /** The account they picked (an ID from the suggestions) or typed (a name or email). */
  async function findAccount(raw: string): Promise<Account | string> {
    const want = raw.trim();
    const found = await d.owui.searchUsers(want).catch((err: Error) => err);
    if (found instanceof Error) return `I couldn't search the website's accounts: ${found.message}`;
    const exact = found.filter((u) => u.id === want || u.email?.toLowerCase() === want.toLowerCase() || u.name.toLowerCase() === want.toLowerCase());
    if (exact.length === 1) return exact[0]!;
    if (found.length === 1) return found[0]!;
    if (!found.length) {
      // An ID from the suggestions that search doesn't match by text: look through everyone.
      const all = await d.owui.searchUsers("").catch(() => []);
      const byId = all.find((u) => u.id === want);
      return byId ?? `No website account matches "${want}". Pick one from the suggestions.`;
    }
    return `"${want}" matches ${found.length} accounts. Pick one from the suggestions.`;
  }

  async function suggestAccounts(i: AutocompleteInteraction) {
    const typed = String(i.options.getFocused() ?? "");
    const users = await d.owui.searchUsers(typed).catch(() => []);
    await i.respond(
      users.slice(0, 25).map((u) => {
        const l = d.links.get(u.id);
        return { name: truncate(`${label(u)}${l ? " · linked" : ""}`, 100), value: u.id };
      }),
    );
  }

  return [
    {
      ...ADMIN,
      group: GROUP,
      name: "link",
      description: "Link a website account to a Discord member (same powers on the website as in Discord)",
      build: (b) =>
        b
          .addStringOption((o) => o.setName("account").setDescription("Their website account (name or email)").setRequired(true).setAutocomplete(true))
          .addUserOption((o) => o.setName("member").setDescription("Who it belongs to (default: you)")),
      autocomplete: suggestAccounts,
      execute: async (i: ChatInputCommandInteraction) => {
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        const account = await findAccount(i.options.getString("account", true));
        if (typeof account === "string") return void (await i.editReply(`❌ ${account}`));
        const user = i.options.getUser("member") ?? i.user;
        if (user.bot) return void (await i.editReply("❌ Pick a person, not a bot."));
        const before = d.links.get(account.id);
        d.links.set({ owuiId: account.id, owuiName: account.name, discordId: user.id, linkedBy: i.user.id, at: Date.now() });
        log.info(`ai: ${i.user.id} linked website account ${account.name} (${account.id}) to ${user.id}${before && before.discordId !== user.id ? ` (was ${before.discordId})` : ""}`);
        const moved = before && before.discordId !== user.id ? `\nIt was linked to <@${before.discordId}> before.` : "";
        await i.editReply({
          content: `🔗 Linked the website account **${label(account)}** to <@${user.id}>. Chatting on the website, they now get the same tools and powers as in Discord. What the bot shows appears as cards in the chat, and their requests get a live tracker card right there.${moved}`,
          allowedMentions: { parse: [] },
        });
      },
    },
    {
      ...ADMIN,
      group: GROUP,
      name: "unlink",
      description: "Unlink a website account (it keeps look-ups only)",
      build: (b) => b.addStringOption((o) => o.setName("account").setDescription("The linked website account").setRequired(true).setAutocomplete(true)),
      autocomplete: async (i) => {
        const typed = String(i.options.getFocused() ?? "").toLowerCase();
        await i.respond(
          d.links
            .list()
            .filter((l) => !typed || l.owuiName.toLowerCase().includes(typed))
            .slice(0, 25)
            .map((l) => ({ name: truncate(l.owuiName, 100), value: l.owuiId })),
        );
      },
      execute: async (i) => {
        const raw = i.options.getString("account", true);
        const link = d.links.get(raw) ?? d.links.list().find((l) => l.owuiName.toLowerCase() === raw.toLowerCase());
        const gone = link && d.links.remove(link.owuiId);
        if (gone) log.info(`ai: ${i.user.id} unlinked website account ${gone.owuiName} (${gone.owuiId})`);
        await i.reply({
          content: gone ? `🔓 Unlinked **${gone.owuiName}** from <@${gone.discordId}>. On the website it can only look things up now.` : `❌ No linked website account called "${raw}".`,
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
      },
    },
    {
      ...ADMIN,
      group: GROUP,
      name: "linked",
      description: "List website accounts linked to Discord members",
      execute: async (i) => {
        const all = d.links.list();
        const lines = all.map((l) => `• **${l.owuiName}** → <@${l.discordId}> · <t:${Math.floor(l.at / 1000)}:R>`);
        await i.reply({
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.info)
              .setTitle(`🌐 ${all.length} linked website account${all.length === 1 ? "" : "s"}`)
              .setDescription(truncate(lines.join("\n") || "None yet. Use `/admin web link`.", 4000))
              .setFooter({ text: "Accounts that aren't linked can only look things up on the website." }),
          ],
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
      },
    },
  ];
}
