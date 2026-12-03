// The bot's own commands as the AI's tools: the bot registers its MCP endpoint in Open WebUI,
// the (mock) model calls it mid-reply with the chat's ID, and the member sees exactly what the
// command shows: the /request results card, then the live tracker, in the same conversation.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { startOpenWebUI } from "./mockOpenWebUI.mjs";
import { startMock } from "./mockUpstream.mjs";
import { startArrMock } from "./mockArr.mjs";
import { fakeDiscord } from "./fakeDiscord.mjs";
import { fakeConfig, fakeInteraction, json } from "./helpers.mjs";
import { Store } from "../dist/core/db.js";
import { Access } from "../dist/core/access.js";
import { Registry } from "../dist/core/registry.js";
import { RoleDirectory } from "../dist/core/roles.js";
import { Notifier } from "../dist/notify/notifier.js";
import { setDefaultTimeout } from "../dist/core/http.js";
import { buildServices } from "../dist/services/index.js";
import { mediaRequests } from "../dist/modules/mediaRequests.js";
import { requestTracker } from "../dist/modules/requestTracker.js";
import { aiHelperModule } from "../dist/modules/aiHelper.js";
import { startServer } from "../dist/web/server.js";

let owui;
let up;
let arr;
const servers = [];
before(async () => {
  owui = await startOpenWebUI();
  up = await startMock();
  arr = await startArrMock();
  setDefaultTimeout(3000);
});
after(async () => {
  for (const s of servers) s.close();
  await owui.close();
  await up.close();
  await arr.close();
});
beforeEach(() => {
  owui.reset();
  arr.reset();
});

const until = async (fn, ms = 4000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
};

async function setup({ arrApps = false } = {}) {
  const cfg = fakeConfig({
    seerr: { url: `${up.base}/seerr`, apiKey: "k", attributeUsers: false },
    ...(arrApps ? { radarr: { url: `${arr.base}/radarr`, apiKey: "rk" }, sonarr: { url: `${arr.base}/sonarr`, apiKey: "rk" } } : {}),
    ai: { url: owui.url, apiKey: "sk-test", model: "gpt-oss:120b", memberTools: [], adminTools: [], fixTools: [], timeoutSeconds: 5, maxParallel: 2, idleMinutes: 30, hourlyLimit: 0, stallFixes: true, botToolsUrl: "http://placeholder" },
  });
  const store = new Store(cfg.dataDir);
  const d = fakeDiscord();
  const access = new Access(cfg);
  const roles = new RoleDirectory(store, cfg);
  const ctx = { cfg, store, client: d.client, services: buildServices(cfg), notifier: new Notifier(d.client, store, cfg, roles), roles, access, bus: new EventEmitter(), hooks: {} };
  let registry;
  const modules = [mediaRequests, requestTracker, aiHelperModule(() => registry?.help ?? [], () => registry)].map((f) => f(ctx));
  registry = new Registry(modules, cfg, access);
  const server = startServer(0, modules, d.client);
  servers.push(server);
  await new Promise((r) => (server.listening ? r() : server.once("listening", r)));
  cfg.ai.botToolsUrl = `http://127.0.0.1:${server.address().port}`;
  const ai = modules.find((m) => m.name === "ai-helper");
  ai.start();
  ai.stop();
  await until(() => owui.state.toolServers.length && owui.state.mcpCalls.some((c) => c.method === "tools/list"));
  return { cfg, store, ai, registry, ...d };
}

const live = (env, channelId) => env.posts.filter((p) => p.channelId === channelId && !p.deleted);
const rpc = (env, body, headers = {}) =>
  fetch(`${env.cfg.ai.botToolsUrl}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${env.store.kvGet("ai.botToolsKey")}`, ...headers },
    body: JSON.stringify(body),
  });

test("the bot adds its commands to Open WebUI (with the chat ID header) and Open WebUI can reach them", async () => {
  const env = await setup();
  const [conn] = owui.state.toolServers;
  assert.equal(conn.type, "mcp");
  assert.equal(conn.url, `${env.cfg.ai.botToolsUrl}/mcp`);
  assert.equal(conn.auth_type, "bearer");
  assert.equal(conn.key, env.store.kvGet("ai.botToolsKey"));
  assert.match(conn.key, /^mh_/);
  assert.deepEqual(conn.headers, { "X-Chat-Id": "{{CHAT_ID}}" });
  assert.equal(conn.info.id, "mediahub-bot");
  assert.equal(conn.config.enable, true);
  // Every conversation gets the bot's tools.
  await env.ai.commands[0].execute(fakeInteraction({ options: { question: "hi" }, userId: "u1" }));
  assert.ok(owui.state.completions[0].tool_ids.includes("server:mcp:mediahub-bot"));
});

test("/mcp needs the key, answers JSON-RPC, and turns down the newer protocol's probe so clients fall back", async () => {
  const env = await setup();
  const noKey = await fetch(`${env.cfg.ai.botToolsUrl}/mcp`, { method: "POST", body: "{}" });
  assert.equal(noKey.status, 401);
  const init = await (await rpc(env, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } })).json();
  assert.equal(init.result.protocolVersion, "2025-11-25");
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
  const probe = await (await rpc(env, { jsonrpc: "2.0", id: 2, method: "server/discover" })).json();
  assert.equal(probe.error.code, -32601);
  assert.equal((await rpc(env, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  assert.equal((await fetch(`${env.cfg.ai.botToolsUrl}/mcp`)).status, 405);
  const list = await (await rpc(env, [{ jsonrpc: "2.0", id: 3, method: "tools/list" }])).json();
  const names = list[0].result.tools.map((t) => t.name);
  assert.deepEqual(names, ["request_movie", "request_series", "press_button", "suggest_values", "find_title", "title_status"]);
  const call = await (await rpc(env, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "requests", arguments: {} } }, { "x-chat-id": "not-ours" })).json();
  assert.equal(call.result.isError, true);
  assert.match(call.result.content[0].text, /only work while chatting with someone in Discord/);
});

test("DM: asking to request a show runs the real /request and turns its card into the live tracker", async () => {
  const env = await setup();
  const dm = env.dmFor("u1");
  env.client.emit("messageCreate", env.message("u1", "bot request game of thrones", { channel: dm, guild: false }));
  await until(() => live(env, dm.id).some((p) => p.content === "Done, it's on its way."));
  const shown = live(env, dm.id);
  assert.equal(shown.length, 2, "one card (results, then the tracker) and one short line: no duplicate tracker DM");
  assert.equal(shown[0].content, "✅ Requested! This card keeps you posted until it's ready.");
  assert.match(json(shown[0].embeds[0]).title, /📺/);
  assert.deepEqual(json(shown[0].components[0]).components.map((b) => b.label), ["Refresh"]);
  assert.deepEqual(up.calls.filter((c) => c.path === "/seerr/api/v1/request" && c.method === "POST").at(-1).body, { mediaType: "tv", mediaId: 1399, seasons: "all", tvdbId: 121361 });
  const [req] = env.store.pendingRequests();
  assert.equal(req.discordUserId, "u1");
  const t = env.store.sql.prepare("SELECT data FROM request_trackers WHERE request_id = ?").get(req.id);
  assert.equal(JSON.parse(t.data).dmMessageId, shown[0].id, "the card in the DM is the tracker");
  // What the model was told: the results it could press, then the request card.
  const calls = owui.state.mcpCalls.filter((c) => c.method === "tools/call");
  assert.deepEqual(calls.map((c) => c.params.name), ["request_series", "press_button"]);
  assert.match(calls[0].result.content[0].text, /Results for \*\*game of thrones\*\*[\s\S]*"1\. Game of Thrones" \(button id: seerr:tv:1399\)/);
  assert.match(calls[1].result.content[0].text, /✅ Requested!/);
});

test("private thread: the same card in the thread, plus the usual tracker DM", async () => {
  const env = await setup();
  env.client.emit("messageCreate", env.message("u1", "<@bot> bot request game of thrones", { mentionsBot: true }));
  const thread = await until(() => env.threadsMade[0] && env.channels.get(env.threadsMade[0].id));
  await until(() => live(env, thread.id).some((p) => p.content?.includes("Done, it's on its way.")));
  const card = live(env, thread.id).find((p) => p.embeds?.length);
  assert.equal(card.content, "✅ Requested! I've sent you a DM that keeps you posted until it's ready.");
  await until(() => live(env, "dm-u1").some((p) => p.content?.startsWith("📬 Got your request!")));
});

test("/ask: the card takes the place of 'Thinking…' and the answer goes underneath", async () => {
  const env = await setup();
  const i = fakeInteraction({ options: { question: "bot request game of thrones" }, userId: "u1" });
  i.followUp = async (p) => (i.log.push({ type: "followUp", p }), { id: `f${i.log.length}` });
  i.webhook = { editMessage: async (id, p) => i.log.push({ type: "webhookEdit", id, p }) };
  await env.ai.commands[0].execute(i);
  const edits = i.log.filter((l) => l.type === "edit").map((l) => l.p);
  assert.equal(edits[0].content, "💭 Thinking…");
  assert.ok(edits.some((p) => p.content === "✅ Requested! I've sent you a DM that keeps you posted until it's ready." && p.embeds?.length), "the original reply became the request card");
  const follow = i.log.filter((l) => l.type === "followUp").map((l) => l.p);
  assert.equal(follow.at(-1).content, "Done, it's on its way.");
  assert.equal(follow.at(-1).flags, 64, "only they see it");
});

test("members can't run admin commands through the AI, and can only press buttons they were shown", async () => {
  const env = await setup();
  const before = up.calls.length;
  const dm = env.dmFor("u1");
  env.client.emit("messageCreate", env.message("u1", "bot run admin_plex_linked", { channel: dm, guild: false }));
  await until(() => live(env, dm.id).some((p) => p.content?.startsWith("(tool said")));
  assert.match(live(env, dm.id).at(-1).content, /There's no bot command called admin_plex_linked|can't use/);
  assert.equal(live(env, dm.id).length, 1, "nothing else was posted");
  env.client.emit("messageCreate", env.message("u1", 'bot run press_button {"button":"seerr:movie:603"}', { channel: dm, guild: false }));
  await until(() => live(env, dm.id).filter((p) => p.content?.startsWith("(tool said")).length === 2);
  assert.match(live(env, dm.id).at(-1).content, /That button isn't on anything shown in this conversation/);
  assert.equal(up.calls.slice(before).filter((c) => c.path === "/seerr/api/v1/request" && c.method === "POST").length, 0);
});

test("Radarr/Sonarr tools: members get the safe ones, admins all, the stall fixer just these", async () => {
  const env = await setup({ arrApps: true });
  const names = async (conv) => (await env.ai.botTools.list(conv)).map((t) => t.name);
  const safe = ["find_title", "title_status", "downloads", "upcoming", "recent_activity", "search_again", "retry_download"];
  const adminOnly = ["list_releases", "grab_release", "remove_download", "set_monitored"];
  const member = await names({ ownerId: "u1", where: "dm" });
  for (const n of safe) assert.ok(member.includes(n), n);
  for (const n of adminOnly) assert.ok(!member.includes(n), n);
  const admin = await names({ ownerId: "admin1", where: "dm" });
  for (const n of [...safe, ...adminOnly]) assert.ok(admin.includes(n), n);
  assert.deepEqual(await names({ ownerId: "u1", where: "fix" }), [...safe, ...adminOnly]);
  const denied = await env.ai.botTools.call({ id: "x", ownerId: "u1", ownerName: "u1", where: "dm" }, "list_releases", { ref: "movie/949" });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /list_releases is for admins/);
});

test("an agent can find its way: title_status → follow its Next step → check again", async () => {
  const env = await setup({ arrApps: true });
  arr.state.queue.push({ id: 900, app: "radarr", movieId: 2, downloadId: "D1", title: "Alien.1979.1080p-X", size: 100, sizeleft: 0, status: "completed", trackedDownloadState: "importBlocked", trackedDownloadStatus: "warning", statusMessages: [{ messages: ["No files found are eligible for import"] }] });
  arr.state.findable.movies[2] = "Alien.1979.1080p-GOOD";
  const dm = env.dmFor("u1");
  env.client.emit("messageCreate", env.message("u1", "bot traverse movie/348", { channel: dm, guild: false }));
  await until(() => live(env, dm.id).some((p) => p.content?.startsWith("Before:")));
  const answer = live(env, dm.id).at(-1).content;
  assert.match(answer, /^Before: The download is stuck: downloaded but can't be imported/);
  assert.match(answer, /\| Did: retry_download \|/);
  assert.match(answer, /\| After: It's downloading: 25%/);
  assert.deepEqual(owui.state.mcpCalls.filter((c) => c.method === "tools/call").map((c) => c.params.name), ["title_status", "retry_download", "title_status"]);
  assert.ok(arr.calls.some((c) => c.method === "DELETE" && c.path.endsWith("/queue/900") && c.query.blocklist === "true"));
});

