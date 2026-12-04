/**
 * Open WebUI client for the AI helper. Uses Open WebUI's own tool loop
 * ("server-side tool calling"): each conversation is a saved chat in the API
 * key's account, the completion call names the MCP servers to use (tool_ids),
 * Open WebUI runs the model and its tools to the end, and the bot reads the
 * finished answer back from the chat. Tested against Open WebUI 0.13.
 *
 *   POST /api/v1/chats/new                 first turn (user message + empty reply)
 *   POST /api/chat/completions             chat_id + id + stream:true, no session_id → waits until done
 *   GET  /api/v1/chats/:id                 the reply: content, output (tool calls), done
 *   POST /api/v1/chats/:id/messages/:m/resolve   approve or reject a paused tool call
 *
 * Later turns pass parent_id and user_message; Open WebUI adds them to the
 * chat itself and rebuilds the conversation (tool results included) from it.
 */
import { randomUUID } from "node:crypto";
import type { AiConfig } from "../config.js";
import { ApiError, request } from "../core/http.js";
import { sleep } from "../core/util.js";

export interface ToolCall {
  callId: string;
  name: string;
  /** Raw JSON arguments as the model wrote them. */
  args: string;
  status: string;
  output?: string;
}

export interface TurnResult {
  chatId: string;
  /** The assistant message this turn wrote. */
  messageId: string;
  text: string;
  done: boolean;
  calls: ToolCall[];
  /** A tool call waiting for someone to approve it (Open WebUI's Tool Permissions). */
  pending?: ToolCall;
  error?: string;
}

interface StoredMessage {
  id?: string;
  role?: string;
  content?: string;
  done?: boolean;
  error?: unknown;
  output?: Array<Record<string, unknown>>;
}

const TERMINAL = new Set(["completed", "failed", "rejected", "incomplete", "cancelled"]);

/** Tool calls (with their results) from a stored message's output list. */
export function readCalls(output: StoredMessage["output"]): ToolCall[] {
  const items = Array.isArray(output) ? output : [];
  const results = new Map<string, string>();
  for (const o of items) {
    if (o.type !== "function_call_output") continue;
    const parts = Array.isArray(o.output) ? (o.output as Array<{ text?: string }>) : [];
    results.set(String(o.call_id), parts.map((p) => p.text ?? "").join(""));
  }
  return items
    .filter((o) => o.type === "function_call")
    .map((o) => {
      const callId = String(o.call_id ?? o.id ?? "");
      return {
        callId,
        name: String(o.name ?? ""),
        args: typeof o.arguments === "string" ? o.arguments : JSON.stringify(o.arguments ?? {}),
        status: String(o.status ?? ""),
        output: results.get(callId),
      };
    });
}

function errorText(e: unknown): string | undefined {
  if (!e) return undefined;
  if (typeof e === "string") return e;
  if (typeof e === "object" && "content" in (e as object)) return String((e as { content: unknown }).content);
  return JSON.stringify(e).slice(0, 300);
}

export class OpenWebUIClient {
  /** Shown on the status board and in errors. */
  readonly name = "AI helper";

  constructor(private readonly cfg: AiConfig) {}

  private call<T>(path: string, opts: Parameters<typeof request>[2] = {}) {
    return request<T>(this.name, `${this.cfg.url}${path}`, { ...opts, headers: { Authorization: `Bearer ${this.cfg.apiKey}`, ...opts.headers } });
  }

  async health(): Promise<void> {
    await request(this.name, `${this.cfg.url}/health`, { timeoutMs: 5000, as: "none" });
  }

  async version(): Promise<string | undefined> {
    return (await this.call<{ version?: string }>("/api/version", { timeoutMs: 5000 })).version;
  }

  /**
   * The tools attached to the model in Open WebUI (Workspace → Models → Tools). Open WebUI
   * only applies them in its own chat screen, so the bot passes them along itself.
   */
  async modelTools(): Promise<string[]> {
    try {
      const m = await this.call<{ meta?: { toolIds?: string[] } }>(`/api/v1/models/model`, { query: { id: this.cfg.model }, timeoutMs: 15_000 });
      return (m?.meta?.toolIds ?? []).filter((t) => typeof t === "string" && t);
    } catch (err) {
      // A base model (not one made in Workspace → Models) has no entry here.
      if (err instanceof ApiError && (err.status === 404 || err.status === 401)) return [];
      throw err;
    }
  }

  /** Model IDs this API key can use. */
  async models(): Promise<string[]> {
    const r = await this.call<{ data?: Array<{ id: string }> }>("/api/models", { timeoutMs: 15_000 });
    return (r.data ?? []).map((m) => m.id);
  }

  /**
   * One turn: sends `text` and waits for Open WebUI to finish the reply
   * (tools included). Starts a new chat when `chatId` is undefined.
   */
  async turn(opts: {
    chatId?: string;
    parentId?: string;
    title: string;
    system: string;
    text: string;
    toolIds: string[];
    timeoutMs: number;
    /** Called with a new chat's ID before the reply starts (tools may need it mid-reply). */
    onChat?: (chatId: string) => void;
  }): Promise<TurnResult> {
    const model = this.cfg.model;
    const userId = randomUUID();
    const messageId = randomUUID();
    const now = Math.floor(Date.now() / 1000);
    const userMessage = {
      id: userId,
      role: "user",
      content: opts.text,
      parentId: opts.parentId ?? null,
      childrenIds: [messageId],
      timestamp: now,
      models: [model],
    };
    let chatId = opts.chatId;
    if (!chatId) {
      const created = await this.call<{ id: string }>("/api/v1/chats/new", {
        method: "POST",
        body: {
          chat: {
            title: opts.title,
            models: [model],
            // Kept with the chat so a reply that resumes after an approval still has the bot's instructions.
            params: { system: opts.system },
            history: {
              currentId: messageId,
              messages: {
                [userId]: { ...userMessage, parentId: null },
                [messageId]: {
                  id: messageId,
                  role: "assistant",
                  content: "",
                  parentId: userId,
                  childrenIds: [],
                  model,
                  modelName: model,
                  modelIdx: 0,
                  done: false,
                  timestamp: now,
                },
              },
            },
            messages: [{ role: "user", content: opts.text }],
            tags: [],
            timestamp: Date.now(),
          },
        },
      });
      chatId = created.id;
      opts.onChat?.(chatId);
      // Open WebUI names new chats after the first message; put the member's name back.
      await this.setTitle(chatId, opts.title).catch(() => undefined);
    }
    const deadline = Date.now() + opts.timeoutMs;
    try {
      await this.call(`/api/chat/completions`, {
        method: "POST",
        timeoutMs: opts.timeoutMs,
        as: "text",
        body: {
          model,
          // Saved chats only take the system prompt from here; Open WebUI rebuilds the rest from the chat.
          messages: [
            { role: "system", content: opts.system },
            { role: "user", content: opts.text },
          ],
          stream: true,
          chat_id: chatId,
          id: messageId,
          ...(opts.parentId ? { parent_id: opts.parentId } : {}),
          user_message: userMessage,
          tool_ids: opts.toolIds,
          // No title_generation key at all: even "false" makes Open WebUI rename the chat after the first message.
          background_tasks: { tags_generation: false, follow_up_generation: false },
        },
      });
    } catch (err) {
      if (err instanceof ApiError && err.kind === "timeout") await this.stop(chatId);
      throw err;
    }
    return this.waitFor(chatId, messageId, deadline);
  }

  /** Approves or rejects a paused tool call, then waits for the reply to finish. */
  async resolve(chatId: string, messageId: string, callId: string, approve: boolean, timeoutMs: number): Promise<TurnResult> {
    const deadline = Date.now() + timeoutMs;
    await this.call(`/api/v1/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/resolve`, {
      method: "POST",
      timeoutMs,
      body: { call_id: callId, action: approve ? "approve" : "reject" },
    });
    return this.waitFor(chatId, messageId, deadline);
  }

  async message(chatId: string, messageId: string): Promise<TurnResult> {
    const chat = await this.call<{ chat?: { history?: { messages?: Record<string, StoredMessage> } } }>(`/api/v1/chats/${encodeURIComponent(chatId)}`, {
      timeoutMs: 15_000,
    });
    const m = chat.chat?.history?.messages?.[messageId];
    if (!m) return { chatId, messageId, text: "", done: false, calls: [] };
    const calls = readCalls(m.output);
    const resolved = new Set(calls.filter((c) => c.output !== undefined).map((c) => c.callId));
    const pending = calls.find((c) => !resolved.has(c.callId) && !TERMINAL.has(c.status) && (c.status === "pending" || c.status === "requires_approval"));
    return { chatId, messageId, text: m.content ?? "", done: m.done === true, calls, pending, error: errorText(m.error) };
  }

  /** Polls until the reply is finished, waiting for approval, or out of time. */
  private async waitFor(chatId: string, messageId: string, deadline: number): Promise<TurnResult> {
    for (;;) {
      const r = await this.message(chatId, messageId);
      if (r.done || r.pending || r.error) return r;
      if (Date.now() >= deadline) {
        await this.stop(chatId);
        throw new ApiError(this.name, "timeout", `${this.name} took too long to answer`);
      }
      await sleep(1500);
    }
  }

  /**
   * Adds or updates an MCP tool server in Admin Settings → Integrations (needs an admin
   * key). Sends the chat's ID along with every call, so the server knows which chat it's for.
   */
  async registerToolServer(t: { id: string; name: string; url: string; key: string }): Promise<"added" | "updated" | "unchanged"> {
    type Conn = Record<string, unknown> & { type?: string; info?: Record<string, unknown>; config?: Record<string, unknown> };
    const cur = await this.call<{ TOOL_SERVER_CONNECTIONS?: Conn[] }>("/api/v1/configs/tool_servers", { timeoutMs: 15_000 });
    const list = cur.TOOL_SERVER_CONNECTIONS ?? [];
    const at = list.findIndex((c) => c.type === "mcp" && c.info?.id === t.id);
    const prev = at >= 0 ? list[at] : undefined;
    const want: Conn = {
      ...(prev ?? {}),
      type: "mcp",
      url: t.url,
      path: "",
      auth_type: "bearer",
      key: t.key,
      // Which chat (a Discord conversation, or a chat on the website) and which website user is asking.
      // Name, role and groups let website accounts work without Discord (see /admin web access).
      headers: {
        "X-Chat-Id": "{{CHAT_ID}}",
        "X-OpenWebUI-User-Id": "{{USER_ID}}",
        "X-OpenWebUI-User-Name": "{{USER_NAME}}",
        "X-OpenWebUI-User-Email": "{{USER_EMAIL}}",
        "X-OpenWebUI-User-Role": "{{USER_ROLE}}",
        "X-OpenWebUI-User-Groups": "{{USER_GROUPS}}",
      },
      config: {
        ...(prev?.config ?? {}),
        enable: true,
        function_name_filter_list: prev?.config?.function_name_filter_list ?? "",
        // Everyone on the website may connect (Open WebUI's default is admins only); the bot itself
        // decides what each person can do (linked accounts: their Discord powers; others: look-ups).
        // Access set by hand in Open WebUI is kept.
        access_grants: prev?.config?.access_grants ?? [{ principal_type: "user", principal_id: "*", permission: "read" }],
      },
      info: { ...(prev?.info ?? {}), id: t.id, name: t.name, description: "The Discord bot: requests, the Plex library, downloads and fixes" },
    };
    if (prev && JSON.stringify(prev) === JSON.stringify(want)) return "unchanged";
    const next = at >= 0 ? list.map((c, k) => (k === at ? want : c)) : [...list, want];
    await this.call("/api/v1/configs/tool_servers", { method: "POST", body: { TOOL_SERVER_CONNECTIONS: next }, timeoutMs: 15_000 });
    this.registered = want;
    return prev ? "updated" : "added";
  }
  private registered?: Record<string, unknown>;

  /** Asks Open WebUI to connect to a registered tool server: true, or the reason it couldn't. */
  async verifyToolServer(id: string): Promise<true | string> {
    let conn = this.registered;
    if (!conn || (conn.info as Record<string, unknown> | undefined)?.id !== id) {
      const cur = await this.call<{ TOOL_SERVER_CONNECTIONS?: Array<Record<string, unknown>> }>("/api/v1/configs/tool_servers", { timeoutMs: 15_000 });
      conn = (cur.TOOL_SERVER_CONNECTIONS ?? []).find((c) => (c.info as Record<string, unknown> | undefined)?.id === id);
    }
    if (!conn) return "it isn't registered";
    try {
      await this.call("/api/v1/configs/tool_servers/verify", { method: "POST", body: conn, timeoutMs: 30_000 });
      return true;
    } catch (err) {
      return err instanceof ApiError && err.body && typeof err.body === "object" && "detail" in err.body
        ? String((err.body as { detail: unknown }).detail)
        : (err as Error).message;
    }
  }

  /** Website accounts matching a name or email (any signed-in user may search). */
  async searchUsers(query: string): Promise<Array<{ id: string; name: string; email?: string; role?: string }>> {
    type U = { id: string; name?: string; email?: string; role?: string };
    const res = await this.call<{ users?: U[] } | U[]>("/api/v1/users/search", { query: { query: query || undefined }, timeoutMs: 10_000 });
    const users = Array.isArray(res) ? res : (res.users ?? []);
    return users.map((u) => ({ id: u.id, name: u.name || u.email || u.id, email: u.email, role: u.role }));
  }

  async setTitle(chatId: string, title: string): Promise<void> {
    await this.call(`/api/v1/chats/${encodeURIComponent(chatId)}`, { method: "POST", body: { chat: { title } }, timeoutMs: 10_000 });
  }

  /** Stops a reply that's still running (after a timeout). */
  async stop(chatId: string): Promise<void> {
    await this.call(`/api/tasks/chat/${encodeURIComponent(chatId)}/stop`, { method: "POST", timeoutMs: 10_000 }).catch(() => undefined);
  }
}
