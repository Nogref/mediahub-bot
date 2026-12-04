/**
 * Lets other features offer the AI helper when a command comes up empty: an
 * "Ask the helper" button that hands the AI what the member was trying to do.
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import type { Config } from "../config.js";
import { shortId } from "../core/discord.js";
import { TtlCache } from "../core/ttlCache.js";

export const askPrompts = new TtlCache<string, string>(60 * 60_000, 2000);

/** A row with an "Ask the helper" button, or [] when the AI helper is off. */
export function askHelperRow(cfg: Config, prompt: string): ActionRowBuilder<ButtonBuilder>[] {
  if (!cfg.ai) return [];
  const id = shortId();
  askPrompts.set(id, prompt);
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`ai:ask:${id}`).setStyle(ButtonStyle.Primary).setEmoji("🤖").setLabel("Ask the helper"),
    ),
  ];
}
