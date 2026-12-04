/**
 * The contract for the bot's own AI tools (the look-ups and fixes in
 * arrTools.ts, playback_check in playback.ts): what a tool is, what it gets
 * and what it returns. botTools.ts serves them over MCP next to the bot's
 * commands; on the website a tool's card is shown in the chat.
 */
import { ApiError } from "../core/http.js";
import type { CardPayload } from "./lookupCards.js";

export interface ToolCtx {
  /** Admin, or the stall fixer: may use the admin-only tools. */
  admin: boolean;
  /** For per-conversation memory (release lists, search cooldowns). */
  convId: string;
  userId: string;
  /** On the Open WebUI website: also build a card for the chat. */
  web?: boolean;
}

/** A tool's answer: text for the model, and on the website a card for the person. */
export interface ToolOutput {
  text: string;
  card?: CardPayload;
  /** Keep the card up to date (re-run the tool every `poll` ms while it's open). */
  live?: { poll: number };
}

export interface ExtraTool {
  name: string;
  adminOnly?: boolean;
  /** Changes something (searches, retries): not for website accounts nobody has linked. */
  action?: boolean;
  /** Shows a card on the website. */
  card?: boolean;
  description: string;
  inputSchema: Record<string, unknown>;
  run(args: Record<string, unknown>, ctx: ToolCtx): Promise<string | ToolOutput>;
}

/** The text of a tool's answer. */
export const textOf = (o: string | ToolOutput) => (typeof o === "string" ? o : o.text);

/** An expected problem with a clear next step; shown to the model as-is. */
export class ToolError extends Error {}

/** What the model is told when a tool fails: our own message, or what the app said and what to do. */
export function toolFailure(err: unknown): string {
  if (err instanceof ToolError) return err.message;
  if (err instanceof ApiError)
    return `${err.message}. ${err.unreachable ? "That app looks down; try again later." : "Check the inputs, or use title_status to look again."}`;
  return `That didn't work: ${(err as Error).message}`;
}
