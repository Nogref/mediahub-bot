/** Turns the model's answers into Discord messages: chunks, buttons, friendly tool names. */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import type { ToolCall } from "../services/openwebui.js";
import { CONFIRM_MARKER } from "./prompt.js";

export interface Reply {
  content: string;
  components?: ActionRowBuilder<ButtonBuilder>[];
}

const LIMIT = 1900;

/** Removes reasoning blocks some models leave in their text. */
export function clean(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<details type="reasoning"[\s\S]*?<\/details>/gi, "")
    .replace(/<details type="tool_calls"[\s\S]*?<\/details>/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Splits on paragraph, then line, then word boundaries so each piece fits a Discord message. */
export function chunk(text: string, limit = LIMIT): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    let cut = window.lastIndexOf("\n\n");
    if (cut < limit / 3) cut = window.lastIndexOf("\n");
    if (cut < limit / 3) cut = window.lastIndexOf(" ");
    if (cut < limit / 3) cut = limit;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

/** "radarr-safe_delete_movie" → "Delete movie". */
export function friendlyTool(name: string, servers: string[] = []): string {
  let n = name;
  for (const s of [...servers].sort((a, b) => b.length - a.length)) {
    if (n.startsWith(`${s}_`)) {
      n = n.slice(s.length + 1);
      break;
    }
  }
  const words = n
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_\-.]+/g, " ")
    .trim()
    .toLowerCase();
  return words ? words[0]!.toUpperCase() + words.slice(1) : name;
}

/** A few "key: value" pairs, for the approval card. */
export function argSummary(args: string, max = 4): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(args);
  } catch {
    return args.slice(0, 200);
  }
  if (!parsed || typeof parsed !== "object") return "";
  return Object.entries(parsed as Record<string, unknown>)
    .filter(([k, v]) => !k.startsWith("__") && v !== null && v !== undefined && v !== "")
    .slice(0, max)
    .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v).slice(0, 80) : String(v).slice(0, 80)}`)
    .join(" · ");
}

/** Server IDs out of tool IDs ("server:mcp:radarr-safe" → "radarr-safe"). */
export function serverIds(toolIds: string[]): string[] {
  return toolIds.map((t) => t.split(":").at(-1)!).filter(Boolean);
}

export function confirmRow(convId: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`ai:yes:${convId}`).setStyle(ButtonStyle.Success).setLabel("Yes, go ahead"),
    new ButtonBuilder().setCustomId(`ai:no:${convId}`).setStyle(ButtonStyle.Secondary).setLabel("No"),
  );
}

export function approvalRow(convId: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`ai:approve:${convId}`).setStyle(ButtonStyle.Success).setEmoji("✅").setLabel("Go ahead"),
    new ButtonBuilder().setCustomId(`ai:reject:${convId}`).setStyle(ButtonStyle.Danger).setEmoji("✖️").setLabel("Don't"),
  );
}

/**
 * The messages for one answer. The last one carries Yes/No buttons when the
 * model asked for a confirmation, or Go ahead/Don't when Open WebUI paused a
 * tool call for approval.
 */
export function renderAnswer(o: { text: string; convId: string; pending?: ToolCall; servers?: string[]; didSomething?: boolean }): Reply[] {
  let text = clean(o.text);
  const asksConfirm = text.toLowerCase().includes(CONFIRM_MARKER);
  if (asksConfirm) text = text.replace(/\[\[confirm\]\]/gi, "").trim();
  if (o.pending) {
    const action = friendlyTool(o.pending.name, o.servers);
    const args = argSummary(o.pending.args);
    const card = `✋ **This needs your OK first:** ${action}${args ? `\n-# ${args}` : ""}`;
    text = text ? `${text}\n\n${card}` : card;
  }
  if (!text) text = o.didSomething ? "✅ Done." : "🤔 I didn't come up with an answer. Could you say that another way?";
  const parts = chunk(text);
  const replies: Reply[] = parts.map((content) => ({ content }));
  const last = replies.at(-1)!;
  if (o.pending) last.components = [approvalRow(o.convId)];
  else if (asksConfirm) last.components = [confirmRow(o.convId)];
  return replies;
}
