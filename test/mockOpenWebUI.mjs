// A small stand-in for Open WebUI 0.13's chat API, matching what the real one does
// (checked against a real instance): saved chats with a message tree, completions that
// run a scripted "model" with tool calls, pauses for approval, and resolve.
import http from "node:http";
import { randomUUID } from "node:crypto";

const USERS = () => [
  { id: "owui-admin", name: "Owner", email: "owner@example.com", role: "admin" },
  { id: "w1", name: "Wendy", email: "wendy@example.com", role: "user" },
  { id: "w2", name: "Walt", email: "walt@example.com", role: "user" },
];

export async function startOpenWebUI() {
  const state = {
    chats: new Map(),
    calls: [],
    completions: [],
    approvals: false, // Tool Permissions on: risky calls pause
    down: false,
    delayMs: 0,
    nextRequestId: 501,
    stops: [],
    modelTools: {}, // model id → tools attached in Workspace → Models
    toolServers: [], // Admin Settings → Integrations
    mcpCalls: [],
    users: USERS(), // website accounts
  };

  /** Calls a registered MCP server the way Open WebUI does: bearer key + templated headers. */
  async function mcp(conn, chatId, method, params) {
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${conn.key}` };
    // The API key belongs to the admin account, as with the bot's real key.
    for (const [k, v] of Object.entries(conn.headers ?? {})) headers[k] = String(v).replaceAll("{{CHAT_ID}}", chatId).replaceAll("{{USER_ID}}", "owui-admin");
    const r = await fetch(conn.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    if (r.status !== 200) throw new Error(`MCP server answered HTTP ${r.status}`);
    const j = await r.json();
    state.mcpCalls.push({ method, params, result: j.result, error: j.error });
    if (j.error) throw new Error(j.error.message);
    return j.result;
  }
  const textOf = (result) => (result?.content ?? []).map((c) => c.text).join("");

  const userTurns = (chat, fromId) => {
    let n = 0;
    for (let id = fromId; id; id = chat.history.messages[id]?.parentId) if (chat.history.messages[id]?.role === "user") n++;
    return n;
  };

  /** The scripted model: decides what to "say" and which tools to "call". */
  async function run(chat, msg, text, toolIds) {
    const tools = toolIds.map((t) => t.split(":").at(-1));
    const out = [];
    const t = text.toLowerCase();
    const call = (name, args, result, status = "completed") => {
      const callId = `call_${randomUUID().slice(0, 6)}`;
      out.push({ type: "function_call", call_id: callId, name: `${tools[0]}_${name}`, arguments: JSON.stringify(args), status });
      if (status === "completed")
        out.push({ type: "function_call_output", call_id: callId, output: [{ type: "input_text", text: JSON.stringify(result) }], status: "completed" });
      return callId;
    };
    const bot = state.toolServers.find((c) => toolIds.includes(`server:mcp:${c.info?.id}`));
    const botCall = async (name, args) => {
      const callId = `call_${randomUUID().slice(0, 6)}`;
      const result = await mcp(bot, chat.id, "tools/call", { name, arguments: args });
      out.push({ type: "function_call", call_id: callId, name: `${bot.info.id}_${name}`, arguments: JSON.stringify(args), status: "completed" });
      out.push({ type: "function_call_output", call_id: callId, output: [{ type: "input_text", text: textOf(result) }], status: "completed" });
      return textOf(result);
    };
    if (bot && t.startsWith("bot request ")) {
      const shown = await botCall("request_series", { query: text.slice("bot request ".length) });
      const button = /button id: (seerr:tv:\d+)/.exec(shown)?.[1];
      if (button) await botCall("press_button", { button });
      msg.content = button ? "Done, it's on its way." : "I couldn't find it.";
    } else if (bot && t.startsWith("bot traverse ")) {
      // What a good agent does: look, follow the first "Next:" step, look again.
      const ref = text.slice("bot traverse ".length).trim();
      const first = await botCall("title_status", { ref });
      const step = /Next:\n• (\w+) (\{[^}]*\})/.exec(first);
      if (step) await botCall(step[1], JSON.parse(step[2]));
      const after = await botCall("title_status", { ref });
      msg.content = `Before: ${/Diagnosis: (.*)/.exec(first)?.[1]} | Did: ${step?.[1] ?? "nothing"} | After: ${/Diagnosis: (.*)/.exec(after)?.[1]}`;
    } else if (bot && t.startsWith("bot run ")) {
      const [name, json] = text.slice("bot run ".length).split(/ (.*)/s);
      const shown = await botCall(name, json ? JSON.parse(json) : {});
      msg.content = `(tool said: ${shown})`;
    } else if (t.includes("stuck")) {
      if (tools.length) call("search_movie", { movieId: 7 }, { ok: true });
      msg.content = "Started a new search.\nRESULT: fixed - I started a fresh search and it found a new copy.";
    } else if (t.includes("cant fix")) {
      msg.content = "Checked everything.\nRESULT: not fixed - no releases exist on any indexer yet.";
    } else if (t.includes("request") && tools.length) {
      const id = state.nextRequestId++;
      call("request_media", { tmdbId: 438631, mediaType: "movie" }, { id, status: "approved", media: { tmdbId: 438631 } });
      msg.content = "Done! I've asked for **Dune (2021)**.";
    } else if (t.includes("delete") && tools.length) {
      if (state.approvals) {
        call("delete_movie", { movieId: 7, deleteFiles: true }, null, "pending");
        msg.content = "";
        msg.done = false;
        msg.output = out;
        return;
      }
      call("delete_movie", { movieId: 7, deleteFiles: true }, { deleted: 7 });
      msg.content = "Deleted.";
    } else if (t.includes("confirm")) {
      msg.content = "Should I replace the file for **Dune (2021)**?\n[[confirm]]";
    } else if (t.includes("boom")) {
      msg.error = { content: "model crashed" };
      msg.content = "";
    } else {
      msg.content = `Echo: ${text} (turn ${userTurns(chat, msg.parentId)})`;
    }
    msg.output = [...out, { type: "message", content: [{ type: "output_text", text: msg.content }] }];
    msg.done = true;
  }

  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const url = new URL(req.url, "http://x");
    const p = url.pathname;
    const body = raw ? JSON.parse(raw) : undefined;
    state.calls.push({ method: req.method, path: p, body, auth: req.headers.authorization });
    const send = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(data === undefined ? "null" : JSON.stringify(data));
    };
    if (state.down) return send(502, { detail: "bad gateway" });
    if (req.headers.authorization !== "Bearer sk-test" && p !== "/health") return send(401, { detail: "Not authenticated" });
    let m;
    if (p === "/health") return send(200, { status: true });
    if (p === "/api/version") return send(200, { version: "0.13.5" });
    if (p === "/api/models") return send(200, { data: [{ id: "gpt-oss:120b" }, { id: "plex-assistant" }] });
    if (p === "/api/v1/models/model") {
      const id = url.searchParams.get("id");
      return state.modelTools[id]
        ? send(200, { id, meta: { toolIds: state.modelTools[id] } })
        : send(404, { detail: "We could not find what you're looking for :/" });
    }
    if (p === "/api/v1/chats/new" && req.method === "POST") {
      const id = randomUUID();
      state.chats.set(id, { id, title: body.chat.title, params: body.chat.params, history: body.chat.history });
      return send(200, { id });
    }
    if ((m = p.match(/^\/api\/v1\/chats\/([^/]+)$/))) {
      const chat = state.chats.get(m[1]);
      if (!chat) return send(401, { detail: "We could not find what you're looking for :/" });
      if (req.method === "POST") {
        if (body.chat.title) chat.title = body.chat.title;
        return send(200, { id: chat.id, title: chat.title });
      }
      return send(200, { id: chat.id, title: chat.title, chat: { history: chat.history, params: chat.params } });
    }
    if (p === "/api/chat/completions" && req.method === "POST") {
      state.completions.push(body);
      const chat = state.chats.get(body.chat_id);
      if (!chat) return send(404, { detail: "Chat not found" });
      const msgs = chat.history.messages;
      const u = body.user_message;
      msgs[u.id] ??= { ...u, parentId: body.parent_id ?? null };
      if (body.parent_id && msgs[body.parent_id]) msgs[body.parent_id].childrenIds = [...new Set([...(msgs[body.parent_id].childrenIds ?? []), u.id])];
      msgs[body.id] ??= { id: body.id, role: "assistant", content: "", parentId: u.id, childrenIds: [], done: false };
      chat.history.currentId = body.id;
      if (state.delayMs) await new Promise((r) => setTimeout(r, state.delayMs));
      await run(chat, msgs[body.id], u.content, body.tool_ids ?? []);
      return send(200, null);
    }
    if ((m = p.match(/^\/api\/v1\/chats\/([^/]+)\/messages\/([^/]+)\/resolve$/))) {
      const chat = state.chats.get(m[1]);
      const msg = chat?.history.messages[m[2]];
      const fc = msg?.output?.find((o) => o.type === "function_call" && o.call_id === body.call_id);
      if (!fc || fc.status !== "pending") return send(409, { detail: "Tool call has already been resolved." });
      if (body.action === "approve") {
        fc.status = "completed";
        msg.output.push({ type: "function_call_output", call_id: fc.call_id, output: [{ type: "input_text", text: '{"deleted":7}' }], status: "completed" });
        msg.content = "Deleted it.";
      } else {
        fc.status = "rejected";
        msg.output.push({
          type: "function_call_output",
          call_id: fc.call_id,
          output: [{ type: "input_text", text: "Error: tool call rejected by user." }],
          status: "rejected",
        });
        msg.content = "Okay, I left it alone.";
      }
      msg.done = true;
      return send(200, { status: true, chat_id: m[1], message_id: m[2] });
    }
    if (p === "/api/v1/configs/tool_servers") {
      if (req.method === "POST") state.toolServers = body.TOOL_SERVER_CONNECTIONS;
      return send(200, { TOOL_SERVER_CONNECTIONS: state.toolServers });
    }
    if (p === "/api/v1/configs/tool_servers/verify" && req.method === "POST") {
      try {
        await mcp(body, "", "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "mock", version: "1" } });
        const list = await mcp(body, "", "tools/list", {});
        return send(200, { status: true, tools: list.tools.length });
      } catch (err) {
        return send(400, { detail: `Failed to connect: ${err.message}` });
      }
    }
    if (p === "/api/v1/users/search") {
      const q = (url.searchParams.get("query") ?? "").toLowerCase();
      const users = state.users.filter((u) => !q || u.name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q));
      return send(200, { users, total: users.length });
    }
    if ((m = p.match(/^\/api\/tasks\/chat\/([^/]+)\/stop$/))) {
      state.stops.push(m[1]);
      return send(200, { status: true });
    }
    return send(404, { detail: `mock: no route ${req.method} ${p}` });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}`,
    reset() {
      Object.assign(state, {
        chats: new Map(),
        calls: [],
        completions: [],
        approvals: false,
        down: false,
        delayMs: 0,
        stops: [],
        modelTools: {},
        toolServers: [],
        mcpCalls: [],
        users: USERS(),
      });
    },
    close: () => new Promise((r) => server.close(r)),
  };
}
