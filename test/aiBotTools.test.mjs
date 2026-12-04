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
    plex: { url: `${up.base}/plex`, token: "pt", movieLibraries: [] },
    ...(arrApps ? { radarr: { url: `${arr.base}/radarr`, apiKey: "rk" }, sonarr: { url: `${arr.base}/sonarr`, apiKey: "rk" } } : {}),
    ai: {
      url: owui.url,
      apiKey: "sk-test",
      model: "gpt-oss:120b",
      memberTools: [],
      adminTools: [],
      fixTools: [],
      timeoutSeconds: 5,
      maxParallel: 2,
      idleMinutes: 30,
      hourlyLimit: 0,
      stallFixes: true,
      botToolsUrl: "http://placeholder",
    },
  });
  const store = new Store(cfg.dataDir);
  const d = fakeDiscord();
  const access = new Access(cfg);
  const roles = new RoleDirectory(store, cfg);
  const ctx = {
    cfg,
    store,
    client: d.client,
    services: buildServices(cfg),
    notifier: new Notifier(d.client, store, cfg, roles),
    roles,
    access,
    bus: new EventEmitter(),
    hooks: {},
  };
  let registry;
  const modules = [
    mediaRequests,
    requestTracker,
    aiHelperModule(
      () => registry?.help ?? [],
      () => registry,
    ),
  ].map((f) => f(ctx));
  registry = new Registry(modules, cfg, access);
  const server = startServer(0, modules, d.client);
  servers.push(server);
  await new Promise((r) => (server.listening ? r() : server.once("listening", r)));
  cfg.ai.botToolsUrl = `http://127.0.0.1:${server.address().port}`;
  const ai = modules.find((m) => m.name === "ai-helper");
  ai.startCore();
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
  assert.deepEqual(conn.headers, {
    "X-Chat-Id": "{{CHAT_ID}}",
    "X-OpenWebUI-User-Id": "{{USER_ID}}",
    "X-OpenWebUI-User-Name": "{{USER_NAME}}",
    "X-OpenWebUI-User-Email": "{{USER_EMAIL}}",
    "X-OpenWebUI-User-Role": "{{USER_ROLE}}",
    "X-OpenWebUI-User-Groups": "{{USER_GROUPS}}",
  });
  assert.equal(conn.info.id, "mediahub-bot");
  assert.equal(conn.config.enable, true);
  // Everyone on the website may connect; the bot decides what each person can do.
  assert.deepEqual(conn.config.access_grants, [{ principal_type: "user", principal_id: "*", permission: "read" }]);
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
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false }, resources: { listChanged: false } });
  const probe = await (await rpc(env, { jsonrpc: "2.0", id: 2, method: "server/discover" })).json();
  assert.equal(probe.error.code, -32601);
  assert.equal((await rpc(env, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  assert.equal((await fetch(`${env.cfg.ai.botToolsUrl}/mcp`)).status, 405);
  const list = await (await rpc(env, [{ jsonrpc: "2.0", id: 3, method: "tools/list" }])).json();
  const names = list[0].result.tools.map((t) => t.name);
  assert.deepEqual(names, [
    "request_movie",
    "request_series",
    "request_collection",
    "press_button",
    "suggest_values",
    "find_title",
    "library_search",
    "what_to_watch",
    "recently_added",
    "title_status",
    "playback_check",
  ]);
  const call = await (
    await rpc(env, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "requests", arguments: {} } }, { "x-chat-id": "not-ours" })
  ).json();
  assert.equal(call.result.isError, true);
  assert.match(call.result.content[0].text, /only work in a chat it knows/);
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
  assert.deepEqual(
    json(shown[0].components[0]).components.map((b) => b.label),
    ["Refresh"],
  );
  assert.deepEqual(up.calls.filter((c) => c.path === "/seerr/api/v1/request" && c.method === "POST").at(-1).body, {
    mediaType: "tv",
    mediaId: 1399,
    seasons: "all",
    tvdbId: 121361,
  });
  const [req] = env.store.pendingRequests();
  assert.equal(req.discordUserId, "u1");
  const t = env.store.sql.prepare("SELECT data FROM request_trackers WHERE request_id = ?").get(req.id);
  assert.equal(JSON.parse(t.data).dmMessageId, shown[0].id, "the card in the DM is the tracker");
  // What the model was told: the results it could press, then the request card.
  const calls = owui.state.mcpCalls.filter((c) => c.method === "tools/call");
  assert.deepEqual(
    calls.map((c) => c.params.name),
    ["request_series", "press_button"],
  );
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
  assert.ok(
    edits.some((p) => p.content === "✅ Requested! I've sent you a DM that keeps you posted until it's ready." && p.embeds?.length),
    "the original reply became the request card",
  );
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
  const safe = [
    "find_title",
    "library_search",
    "what_to_watch",
    "recently_added",
    "title_status",
    "downloads",
    "upcoming",
    "recent_activity",
    "search_again",
    "retry_download",
  ];
  const adminOnly = ["list_releases", "grab_release", "remove_download", "set_monitored"];
  const member = await names({ ownerId: "u1", where: "dm" });
  for (const n of safe) assert.ok(member.includes(n), n);
  for (const n of adminOnly) assert.ok(!member.includes(n), n);
  const admin = await names({ ownerId: "admin1", where: "dm" });
  for (const n of [...safe, ...adminOnly]) assert.ok(admin.includes(n), n);
  assert.deepEqual(await names({ ownerId: "u1", where: "fix" }), [...safe, ...adminOnly, "playback_check"]);
  const denied = await env.ai.botTools.call({ id: "x", ownerId: "u1", ownerName: "u1", where: "dm" }, "list_releases", { ref: "movie/949" });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /list_releases is for admins/);
});

test("an agent can find its way: title_status → follow its Next step → check again", async () => {
  const env = await setup({ arrApps: true });
  arr.state.queue.push({
    id: 900,
    app: "radarr",
    movieId: 2,
    downloadId: "D1",
    title: "Alien.1979.1080p-X",
    size: 100,
    sizeleft: 0,
    status: "completed",
    trackedDownloadState: "importBlocked",
    trackedDownloadStatus: "warning",
    statusMessages: [{ messages: ["No files found are eligible for import"] }],
  });
  arr.state.findable.movies[2] = "Alien.1979.1080p-GOOD";
  const dm = env.dmFor("u1");
  env.client.emit("messageCreate", env.message("u1", "bot traverse movie/348", { channel: dm, guild: false }));
  await until(() => live(env, dm.id).some((p) => p.content?.startsWith("Before:")));
  const answer = live(env, dm.id).at(-1).content;
  assert.match(answer, /^Before: The download is stuck: downloaded but can't be imported/);
  assert.match(answer, /\| Did: retry_download \|/);
  assert.match(answer, /\| After: It's downloading: 25%/);
  assert.deepEqual(
    owui.state.mcpCalls.filter((c) => c.method === "tools/call").map((c) => c.params.name),
    ["title_status", "retry_download", "title_status"],
  );
  assert.ok(arr.calls.some((c) => c.method === "DELETE" && c.path.endsWith("/queue/900") && c.query.blocklist === "true"));
});

// ---- the Open WebUI website itself ---------------------------------------------------

const web = (env, user, chat = "site-chat-1") => ({ "x-chat-id": chat, "x-openwebui-user-id": user });
const toolNames = async (env, headers) =>
  (await (await rpc(env, { jsonrpc: "2.0", id: 1, method: "tools/list" }, headers)).json()).result.tools.map((t) => t.name);
const callTool = async (env, headers, name, args = {}) =>
  (await (await rpc(env, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }, headers)).json()).result;

test("website: an account nobody linked can look things up, nothing more", async () => {
  const env = await setup({ arrApps: true });
  const names = await toolNames(env, web(env, "w1"));
  assert.deepEqual(names, [
    "find_title",
    "library_search",
    "what_to_watch",
    "recently_added",
    "title_status",
    "downloads",
    "upcoming",
    "recent_activity",
    "playback_check",
  ]);
  for (const [name, args] of [
    ["request_movie", { query: "heat" }],
    ["search_again", { ref: "movie/949" }],
    ["list_releases", { ref: "movie/949" }],
  ]) {
    const r = await callTool(env, web(env, "w1"), name, args);
    assert.equal(r.isError, true, name);
    assert.match(r.content[0].text, /can only look things up for now[\s\S]*\/admin web link[\s\S]*\/admin web access/, name);
  }
  // Look-ups work.
  const found = await callTool(env, web(env, "w1"), "library_search", { query: "heat" });
  assert.equal(found.isError, undefined);
  assert.match(found.content[0].text, /Heat \(1995\) · movie · ref movie\/949 · ✅ on Plex \(Movies, 1080p/);
  // And the instructions Open WebUI adds to the prompt say so.
  const init = await (await rpc(env, { jsonrpc: "2.0", id: 3, method: "initialize", params: {} }, web(env, "w1"))).json();
  assert.match(init.result.instructions, /Never say something isn't on Plex until library_search/);
  assert.match(init.result.instructions, /can only look things up for now/);
});

test("website: /admin web link gives an account its member's tools; commands run as them", async () => {
  const env = await setup();
  const sub = (name) => env.ai.subcommands.find((s) => s.name === name);
  assert.equal(sub("link").group.name, "web");
  assert.equal(sub("link").gate, "admin");
  // Suggestions come from the website's accounts.
  const ac = fakeInteraction({ options: { __focused: "wen" }, userId: "admin1" });
  await sub("link").autocomplete(ac);
  assert.deepEqual(ac.log[0].c, [{ name: "Wendy (wendy@example.com)", value: "w1" }]);
  const i = fakeInteraction({ options: { account: "w1" }, userId: "admin1" });
  i.options.getUser = (n) => (n === "member" ? { id: "u1", bot: false } : null);
  await sub("link").execute(i);
  assert.match(i.last().content, /Linked the website account \*\*Wendy \(wendy@example.com\)\*\* to <@u1>/);

  const names = await toolNames(env, web(env, "w1"));
  for (const n of ["request_movie", "request_series", "press_button", "find_title", "library_search"]) assert.ok(names.includes(n), n);
  const init = await (await rpc(env, { jsonrpc: "2.0", id: 3, method: "initialize", params: {} }, web(env, "w1"))).json();
  assert.match(init.result.instructions, /linked to their Discord account, so commands run as them/);

  // /request movie on the website: the results card comes back as text with its buttons.
  const shown = await callTool(env, web(env, "w1"), "request_movie", { query: "heat" });
  assert.equal(shown.isError, undefined);
  assert.match(shown.content[0].text, /^Shown to them as a card in the chat, with working buttons/);
  const button = /\(button id: ([^)]+)\)/.exec(shown.content[0].text)?.[1];
  assert.ok(button, shown.content[0].text);
  // Nothing was posted in Discord channels for this (the website chat has no channel).
  assert.equal(env.posts.filter((p) => p.channelId && !p.channelId.startsWith("dm")).length, 0);
  // press_button works on the website too, but only in the chat that showed it.
  const elsewhere = await callTool(env, web(env, "w1", "another-chat"), "press_button", { button });
  assert.equal(elsewhere.isError, true);

  const listed = fakeInteraction({ userId: "admin1" });
  await sub("linked").execute(listed);
  assert.match(json(listed.last().embeds[0]).description, /\*\*Wendy\*\* → <@u1>/);
  const un = fakeInteraction({ options: { account: "w1" }, userId: "admin1" });
  await sub("unlink").execute(un);
  assert.match(un.last().content, /Unlinked \*\*Wendy\*\* from <@u1>/);
  assert.ok(!(await toolNames(env, web(env, "w1"))).includes("request_movie"));
});

test("Discord conversations keep working with the website user header present (it's the API key's owner)", async () => {
  const env = await setup();
  const dm = env.dmFor("u1");
  env.client.emit("messageCreate", env.message("u1", "bot request game of thrones", { channel: dm, guild: false }));
  await until(() => live(env, dm.id).some((p) => p.content === "Done, it's on its way."));
  assert.ok(owui.state.mcpCalls.some((c) => c.method === "tools/call" && c.params.name === "request_series" && !c.result?.isError));
});

// ---- cards and live trackers on the website ---------------------------------------------

const read = async (env, headers, uri) => {
  const j = await (await rpc(env, { jsonrpc: "2.0", id: 9, method: "resources/read", params: { uri } }, headers)).json();
  if (j.error) return { rpcError: j.error };
  const c = j.result.contents[0];
  return c.mimeType === "application/json" ? JSON.parse(c.text) : c;
};
async function linked(env, account, member) {
  const i = fakeInteraction({ options: { account }, userId: "admin1" });
  i.options.getUser = (n) => (n === "member" ? { id: member, bot: false } : null);
  await env.ai.subcommands.find((s) => s.name === "link").execute(i);
}

test("website cards: the command's card, a tap on it, and the live tracker it turns into", async () => {
  const env = await setup();
  await linked(env, "w1", "u1");
  const me = web(env, "w1");
  // Open WebUI draws command tools with the card app (only on the website).
  const list = (await (await rpc(env, { jsonrpc: "2.0", id: 1, method: "tools/list" }, me)).json()).result.tools;
  assert.deepEqual(list.find((t) => t.name === "request_movie")._meta, { ui: { resourceUri: "ui://mediahub-bot/card.html" } });
  assert.equal(list.find((t) => t.name === "press_button")._meta, undefined);
  assert.deepEqual(list.find((t) => t.name === "find_title")._meta, { ui: { resourceUri: "ui://mediahub-bot/card.html" } }, "look-ups have cards too");
  const discord = (await env.ai.botTools.list({ id: "x", where: "dm", ownerId: "u1", ownerName: "u1" })).find((t) => t.name === "request_movie");
  assert.equal(discord._meta, undefined, "Discord conversations don't get the card app");

  // The app itself.
  const app = await read(env, me, "ui://mediahub-bot/card.html");
  assert.equal(app.mimeType, "text/html;profile=mcp-app");
  assert.match(app.text, /ui\/initialize/);
  assert.ok(app._meta.ui.csp.resourceDomains.includes("https://image.tmdb.org"));

  // /request movie: one card, described for the model, with the card in _meta for the app.
  const result = await callTool(env, me, "request_movie", { query: "matrix" });
  const [snap] = result._meta["mediahub/cards"].cards;
  assert.match(snap.card.id, /^c_/);
  assert.equal(snap.card.embeds.length > 0 || snap.card.content.length > 0, true);
  const results = snap.card.rows.flatMap((r) => r.buttons ?? []);
  const pick = results.find((b) => b.id === "seerr:movie:603");
  assert.equal(pick.label, "1. The Matrix");
  assert.ok(snap.poll > 0, "a fresh card is polled");

  // Polling: unchanged → just the next poll time.
  assert.deepEqual(Object.keys(await read(env, me, `mediahub://card/${snap.card.id}?v=${snap.etag}`)).sort(), ["etag", "poll", "unchanged"]);

  // Someone else's card: no.
  await linked(env, "w2", "u2");
  const theirs = await read(env, web(env, "w2"), `mediahub://card/${snap.card.id}`);
  assert.equal(theirs.gone, true);
  assert.match(theirs.error, /belongs to someone else/);
  assert.match(
    (await read(env, me, `mediahub://press/${snap.card.id}?button=seerr:movie:604&n=abcdef123456`)).error,
    /isn't on the card any more/,
    "disabled buttons can't be pressed",
  );

  // A tap on "1. The Matrix": requested, and the same card becomes the live tracker (no DM card).
  const before = up.calls.length;
  const tapped = await read(env, me, `mediahub://press/${snap.card.id}?button=${encodeURIComponent("seerr:movie:603")}&n=nonce-one-123`);
  assert.equal(tapped.error, undefined, tapped.error);
  assert.equal(up.calls.slice(before).filter((c) => c.path === "/seerr/api/v1/request" && c.method === "POST").length, 1);
  const live = await until(async () => {
    const r = await read(env, me, `mediahub://card/${snap.card.id}`);
    return r.card?.tracker ? r : undefined;
  });
  assert.equal(live.card.content, "✅ Requested! This card keeps you posted until it's ready.");
  assert.equal(live.card.tracker.final, false);
  assert.ok(live.poll > 0 && live.poll <= 15_000);
  assert.ok(live.card.rows.some((r) => r.buttons?.some((b) => b.label === "Refresh")));
  assert.equal(env.posts.filter((p) => p.channelId?.startsWith("dm")).filter((p) => p.embeds?.length).length, 0, "no tracker card in their Discord DMs");
  // The same tap again (a retry): nothing happens twice.
  const again = await read(env, me, `mediahub://press/${snap.card.id}?button=${encodeURIComponent("seerr:movie:603")}&n=nonce-one-123`);
  assert.equal(again.error, undefined);
  assert.equal(up.calls.slice(before).filter((c) => c.path === "/seerr/api/v1/request" && c.method === "POST").length, 1);
  // Refresh works from the website too.
  const refreshed = await read(env, me, `mediahub://press/${snap.card.id}?button=${encodeURIComponent(live.card.rows[0].buttons[0].id)}&n=nonce-two-123`);
  assert.equal(refreshed.error, undefined);
  assert.ok(refreshed.card.tracker);
});

test("website cards: the model's press_button finds a card after a restart, and replies go under it", async () => {
  const env = await setup();
  await linked(env, "w1", "u1");
  const me = web(env, "w1", "chat-7");
  const result = await callTool(env, me, "request_movie", { query: "matrix" });
  const id = result._meta["mediahub/cards"].cards[0].card.id;
  env.ai.botTools.forget("web:chat-7"); // what a restart loses
  const pressed = await callTool(env, me, "press_button", { button: "seerr:movie:603" });
  assert.equal(pressed.isError, undefined, pressed.content[0].text);
  assert.match(pressed.content[0].text, /^Pressed\. The card in the chat updates by itself/);
  const card = await until(async () => {
    const r = await read(env, me, `mediahub://card/${id}`);
    return r.card?.tracker ? r : undefined;
  });
  assert.equal(card.card.content, "✅ Requested! This card keeps you posted until it's ready.");
  // Another chat can't press it.
  assert.equal((await callTool(env, web(env, "w1", "chat-8"), "press_button", { button: "seerr:movie:603" })).isError, true);
});

test("website cards: an unlinked account can't tap, and an admin can look", async () => {
  const env = await setup();
  await linked(env, "w1", "u1");
  const result = await callTool(env, web(env, "w1"), "request_movie", { query: "matrix" });
  const id = result._meta["mediahub/cards"].cards[0].card.id;
  // The admin's own website account.
  await linked(env, "owui-admin", "admin1");
  const seen = await read(env, web(env, "owui-admin"), `mediahub://card/${id}`);
  assert.equal(seen.card.id, id);
  // w1 unlinked: still their card, but taps need the link.
  const un = fakeInteraction({ options: { account: "w1" }, userId: "admin1" });
  await env.ai.subcommands.find((s) => s.name === "unlink").execute(un);
  const r = await read(env, web(env, "w1"), `mediahub://press/${id}?button=seerr:movie:603&n=abcdef123456`);
  assert.match(r.error, /can only look things up for now/);
  assert.equal((await read(env, web(env, "w1"), "mediahub://nothing/here")).rpcError.code, -32002);
});

// ---- look-up cards on the website --------------------------------------------------------

const cardOf = (result) => result._meta["mediahub/cards"].cards[0];

test("look-up cards: library search with Plex posters and a Watch link; find_title with Request buttons", async () => {
  const env = await setup();
  const me = web(env, "w1"); // not linked: look-ups still get cards
  const lib = await callTool(env, me, "library_search", { query: "heat" });
  assert.match(lib.content[0].text, /Best match: Heat \(1995\) is on Plex/);
  assert.match(lib.content[0].text, /They see this as a card in the chat/);
  const card = cardOf(lib).card;
  assert.match(card.content, /On Plex, matching \*\*heat\*\*/);
  assert.equal(card.embeds[0].title, "🎬 Heat (1995)");
  assert.match(card.embeds[0].description, /✅ \*\*On Plex\*\* · Movies · 1080p · added <t:\d+:R>/);
  assert.match(card.embeds[0].thumbnail, /^data:image\/jpeg;base64,/, "the Plex poster, inlined");
  const watch = card.rows[0].buttons[0];
  assert.match(watch.url, /^https:\/\/app\.plex\.tv\/desktop\/#!\/server\/abc123\/details\?key=/);
  // Not on Plex: a way to go and request it.
  const none = cardOf(await callTool(env, me, "library_search", { query: "zzz nothing" })).card;
  assert.equal(none.embeds[0].title, "❌ Not on Plex");
  assert.equal(none.rows[0].buttons[0].id, "aiw:find:zzz nothing");

  const found = cardOf(await callTool(env, me, "find_title", { query: "matrix" })).card;
  assert.match(found.content, /Matches for \*\*matrix\*\*/);
  const ids = found.rows.flatMap((r) => r.buttons.map((b) => b.id ?? b.url));
  assert.ok(ids.includes("seerr:movie:603"), "Request for one that isn't requested");
  assert.ok(ids.includes("aiw:status:movie:603"), "and Details");
  assert.equal(found.embeds[0].thumbnail, "https://image.tmdb.org/t/p/w342/m.jpg");
  // Discord conversations still get plain text.
  const dm = await env.ai.botTools.call({ id: "d", where: "dm", ownerId: "u1", ownerName: "u1" }, "library_search", { query: "heat" });
  assert.equal(dm._meta, undefined);
});

test("look-up cards: tapping Details adds the title's card under it; Request turns the card into the tracker", async () => {
  const env = await setup();
  await linked(env, "w1", "u1");
  const me = web(env, "w1");
  const found = cardOf(await callTool(env, me, "find_title", { query: "matrix" }));
  const details = await read(env, me, `mediahub://press/${found.card.id}?button=${encodeURIComponent("aiw:status:movie:603")}&n=details-tap-1`);
  assert.equal(details.error, undefined, details.error);
  const child = details.card.children.at(-1);
  assert.match(child.embeds[0].title, /The Matrix/);
  assert.ok(child.embeds[0].fields?.some((f) => f.name === "What's going on"));
  const tapped = await read(env, me, `mediahub://press/${found.card.id}?button=${encodeURIComponent("seerr:movie:603")}&n=request-tap-1`);
  assert.equal(tapped.error, undefined, tapped.error);
  const live = await until(async () => {
    const r = await read(env, me, `mediahub://card/${found.card.id}`);
    return r.card?.tracker ? r : undefined;
  });
  assert.equal(live.card.content, "✅ Requested! This card keeps you posted until it's ready.");
});

test("look-up cards: the downloads card stays live", async () => {
  const env = await setup({ arrApps: true });
  const me = web(env, "w1");
  arr.state.queue.push({
    id: 900,
    app: "radarr",
    movieId: 2,
    downloadId: "D1",
    title: "Alien.1979.1080p-X",
    size: 100,
    sizeleft: 75,
    status: "downloading",
    trackedDownloadState: "downloading",
    estimatedCompletionTime: new Date(Date.now() + 600_000).toISOString(),
    added: new Date().toISOString(),
  });
  const first = cardOf(await callTool(env, me, "downloads", {}));
  assert.match(first.card.content, /1 download/);
  assert.match(first.card.embeds[0].description, /▰▰▰▱▱▱▱▱▱▱ 25%|▰▰▱▱▱▱▱▱▱▱ 25%/);
  assert.equal(first.poll, 5000);
  // It moves on; the next read (a few seconds later) shows it.
  arr.state.queue[0].sizeleft = 20;
  env.store.sql.prepare("UPDATE web_cards SET data = json_set(data, '$.updatedAt', 0) WHERE id = ?").run(first.card.id);
  const next = await read(env, me, `mediahub://card/${first.card.id}?v=${first.etag}`);
  assert.match(next.card.embeds[0].description, /80%/);
  // Finished: nothing downloading.
  arr.state.queue = [];
  env.store.sql.prepare("UPDATE web_cards SET data = json_set(data, '$.updatedAt', 0) WHERE id = ?").run(first.card.id);
  env.ai.botTools.lookups.clear(); // the few seconds' shared answer has run out
  const done = await read(env, me, `mediahub://card/${first.card.id}`);
  assert.equal(done.card.embeds[0].description, "Nothing is downloading right now.");
});

// ---- website accounts without Discord ------------------------------------------------------

const person = (user, role = "user", groups = "", chat = "site-chat-1", name = "Wendy") => ({
  "x-chat-id": chat,
  "x-openwebui-user-id": user,
  "x-openwebui-user-name": encodeURIComponent(name),
  "x-openwebui-user-role": role,
  "x-openwebui-user-groups": groups,
});
async function access(env, who, group) {
  const i = fakeInteraction({ options: { who, group }, userId: "admin1" });
  await env.ai.subcommands.find((s) => s.name === "access").execute(i);
  return i.last().content;
}

test("no Discord: with /admin web access, an Open WebUI account requests from a card and gets the live tracker", async () => {
  const env = await setup();
  const me = person("w1", "user", "", "site-chat-1", "Wéndy");
  assert.ok(!(await toolNames(env, me)).includes("request_movie"), "linked accounts only, by default");
  assert.match(await access(env, "everyone"), /Website access: \*\*every Open WebUI account\*\*[\s\S]*without Discord/);
  const names = await toolNames(env, me);
  for (const n of ["request_movie", "request_series", "press_button", "find_title"]) assert.ok(names.includes(n), n);
  for (const n of ["pings", "plex"]) assert.ok(!names.some((x) => x === n || x.startsWith(`${n}_`)), `${n} is Discord-only`);
  const init = await (await rpc(env, { jsonrpc: "2.0", id: 3, method: "initialize", params: {} }, me)).json();
  assert.match(init.result.instructions, /talking with Wéndy on the website\. They don't use Discord/);

  const result = await callTool(env, me, "request_movie", { query: "matrix" });
  const id = cardOf(result).card.id;
  const tapped = await read(env, me, `mediahub://press/${id}?button=${encodeURIComponent("seerr:movie:603")}&n=webonly-tap-1`);
  assert.equal(tapped.error, undefined, tapped.error);
  const live = await until(async () => {
    const r = await read(env, me, `mediahub://card/${id}`);
    return r.card?.tracker ? r : undefined;
  });
  assert.equal(live.card.content, "✅ Requested! This card keeps you posted until it's ready.");
  const req = env.store.pendingRequests().find((r) => r.tmdbId === 603);
  assert.equal(req.discordUserId, "web:w1", "their own request");
  assert.equal(env.posts.filter((p) => p.channelId?.startsWith("dm-web")).length, 0, "nothing tries to DM them");
  // The same account in another chat (or the card's own reads) is the same person.
  assert.ok((await toolNames(env, person("w1", "user", "", "chat-2"))).includes("request_movie"));
});

test("no Discord: pending accounts get nothing more, groups narrow it, Open WebUI admins are admins, and it can be switched off", async () => {
  const env = await setup({ arrApps: true });
  await access(env, "everyone");
  assert.ok(!(await toolNames(env, person("p1", "pending"))).includes("request_movie"), "not approved in Open WebUI yet");
  const admin = await toolNames(env, person("a1", "admin", "", "c", "Owner"));
  assert.ok(admin.includes("list_releases"), "Open WebUI admins get the admin tools");
  assert.ok(!(await toolNames(env, person("w1"))).includes("list_releases"));

  assert.match(await access(env, "group", "Plex Friends"), /the Open WebUI group "Plex Friends"/);
  assert.ok(!(await toolNames(env, person("w2", "user", "Family"))).includes("request_movie"));
  assert.ok((await toolNames(env, person("w3", "user", "Family,plex%20friends"))).includes("request_movie"), "group names: any case");
  assert.match(
    await (async () => {
      const i = fakeInteraction({ options: { who: "group" }, userId: "admin1" });
      await env.ai.subcommands.find((s) => s.name === "access").execute(i);
      return i.last().content;
    })(),
    /Give the group's name/,
  );

  // /admin web linked lists them.
  const listed = fakeInteraction({ userId: "admin1" });
  await env.ai.subcommands.find((s) => s.name === "linked").execute(listed);
  const embed = json(listed.last().embeds[0]);
  assert.match(embed.title, /Website access: the Open WebUI group "Plex Friends"/);
  assert.match(embed.description, /On the website only[\s\S]*\*\*Wendy\*\*/);

  await access(env, "linked");
  assert.ok(!(await toolNames(env, person("w3", "user", "Plex Friends"))).includes("request_movie"), "switched off again");
});

// ---- notify me, what to watch, collections ---------------------------------------------------

test("notify me: an already-requested title offers its own tracker, and tapping it follows the request", async () => {
  const env = await setup();
  await linked(env, "w1", "u1");
  const me = web(env, "w1");
  const found = cardOf(await callTool(env, me, "find_title", { query: "matrix" })).card;
  const notify = found.rows.flatMap((r) => r.buttons).find((b) => b.id === "seerr:movie:605");
  assert.equal(notify.label, "Notify me: 3. The Matrix Revolutions");
  assert.deepEqual(notify.emoji, { text: "🔔" });
  const tapped = await read(env, me, `mediahub://press/${found.id}?button=${encodeURIComponent("seerr:movie:605")}&n=notify-tap-01`);
  assert.equal(tapped.error, undefined, tapped.error);
  const live = await until(async () => {
    const r = await read(env, me, `mediahub://card/${found.id}`);
    return r.card?.tracker ? r : undefined;
  });
  assert.match(live.card.content, /Someone else asked for it first/);
  // The /request card labels it the same way.
  const req = cardOf(await callTool(env, me, "request_movie", { query: "matrix" })).card;
  assert.equal(req.rows[0].buttons[2].label, "Notify me: 3. The Matrix Revolutions");
});

test("what to watch: picks from Plex with Watch links, and Something else", async () => {
  const env = await setup();
  await linked(env, "w1", "u1");
  const me = web(env, "w1");
  const out = await callTool(env, me, "what_to_watch", { mood: "something dark, crime" });
  assert.match(out.content[0].text, /Picks from Plex \(something dark, crime\):\n1\. Heat \(1995\) · movie · ref movie\/949 · ⭐ 8\.3 · 2h 50m · Crime · R/);
  const card = cardOf(out).card;
  assert.match(card.content, /Something to watch/);
  assert.equal(card.embeds[0].title, "🎬 Heat (1995)");
  const again = card.rows.flatMap((r) => r.buttons).find((b) => b.id?.startsWith("aiw:watch:"));
  assert.equal(again.label, "Something else");
  // Something else: new picks in place of the old ones (only Heat fits, so: nothing else).
  const next = await read(env, me, `mediahub://press/${cardOf(out).card.id}?button=${encodeURIComponent(again.id)}&n=watch-again-1`);
  assert.equal(next.error, undefined, next.error);
  assert.equal(next.card.embeds[0].title, "🍿 Nothing fits that");
  // Something with Game of Thrones' genres, for shows.
  const show = await callTool(env, me, "what_to_watch", { mood: "epic fantasy", type: "show" });
  assert.match(show.content[0].text, /Game of Thrones \(2011\) · show/);
});

test("collections: the card, then one tap requests what's missing, each with its own live tracker card", async () => {
  const env = await setup();
  await linked(env, "w1", "u1");
  const me = web(env, "w1");
  const out = await callTool(env, me, "request_collection", { query: "matrix" });
  const card = cardOf(out).card;
  assert.equal(card.embeds[0].title, "📚 The Matrix Collection");
  assert.match(card.embeds[0].description, /➕ The Matrix \(1999\)\n✅ The Matrix Reloaded \(2003\)\n⏳ The Matrix Revolutions \(2003\) · requested/);
  assert.equal(card.embeds[0].footer.text, "1 of 3 on Plex");
  const button = card.rows[0].buttons[0];
  assert.equal(button.label, "Request the 2 not on Plex");
  const before = up.calls.length;
  const tapped = await read(env, me, `mediahub://press/${card.id}?button=${encodeURIComponent(button.id)}&n=collection-tap-1`);
  assert.equal(tapped.error, undefined, tapped.error);
  const posted = up.calls
    .slice(before)
    .filter((c) => c.path === "/seerr/api/v1/request" && c.method === "POST")
    .map((c) => c.body.mediaId);
  assert.deepEqual(posted, [603, 605]);
  assert.match(tapped.card.content, /Requested The Matrix Collection\. Each one has a live tracker below\./);
  const done = await until(async () => {
    const r = await read(env, me, `mediahub://card/${card.id}`);
    return r.card?.children?.length === 2 && r.card.children.every((k) => k.tracker) ? r : undefined;
  });
  assert.deepEqual(
    done.card.children.map((k) => k.embeds[0].title.replace(/^\S+\s/, "")),
    ["The Matrix (1999)", "The Matrix Revolutions (2003)"],
  );
  assert.match(done.card.embeds[1].description, /📨 The Matrix \(1999\)\n📨 The Matrix Revolutions \(2003\) \(someone already asked: you'll get updates too\)/);
});
