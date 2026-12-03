// The AI helper: /ask, DMs, @mentions moved into private threads, approvals and
// confirmations, offline fallbacks, limits, and how it fits with commands-only
// channels, /help and the welcome post. Open WebUI is a mock that behaves like
// 0.13 (see mockOpenWebUI.mjs).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import { startOpenWebUI } from "./mockOpenWebUI.mjs";
import { fakeConfig, fakeInteraction, json } from "./helpers.mjs";
import { Store } from "../dist/core/db.js";
import { Access } from "../dist/core/access.js";
import { setDefaultTimeout } from "../dist/core/http.js";
import { buildServices } from "../dist/services/index.js";
import { aiHelperModule, stripMention } from "../dist/modules/aiHelper.js";
import { commandsOnly } from "../dist/modules/commandsOnly.js";
import { chunk, friendlyTool, argSummary, renderAnswer, clean } from "../dist/ai/format.js";
import { parseFix, systemPrompt } from "../dist/ai/prompt.js";
import { commandHints } from "../dist/ai/fallback.js";
import { askHelperRow, askPrompts } from "../dist/ai/pointer.js";
import { DEFAULT_POSTS, renderPost } from "../dist/modules/posts.js";

let owui;
before(async () => {
  owui = await startOpenWebUI();
  setDefaultTimeout(3000);
});
after(() => owui.close());
beforeEach(() => owui.reset());

const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** A Discord double with a guild, text channels, private threads, DMs and members. */
function fakeDiscord({ admins = ["admin1"] } = {}) {
  const events = new EventEmitter();
  const channels = new Map();
  const posts = []; // { channelId, content, components, deleted }
  let next = 1;
  const makeChannel = (id, extra = {}) => {
    const ch = {
      id,
      typing: 0,
      isSendable: () => true,
      isThread: () => false,
      async sendTyping() { ch.typing++; },
      async send(p) {
        const payload = typeof p === "string" ? { content: p } : p;
        const post = { id: `m${next++}`, channelId: id, ...payload, deleted: false };
        posts.push(post);
        return { ...post, channelId: id, async delete() { post.deleted = true; }, async edit(e) { Object.assign(post, e); } };
      },
      ...extra,
    };
    channels.set(id, ch);
    return ch;
  };
  const member = (id) => ({
    id,
    displayName: id === "admin1" ? "Boss" : `Name-${id}`,
    user: { id, username: id },
    guild: { ownerId: "owner" },
    roles: { cache: { has: (r) => r === "admin-role" && admins.includes(id) } },
    permissions: { has: () => false },
  });
  const guild = {
    id: "g1",
    name: "Test Server",
    members: { fetch: async (id) => (id === "stranger" ? Promise.reject(new Error("Unknown Member")) : member(id)) },
  };
  const threadsMade = [];
  const text = makeChannel("c-general", {
    type: 0, // GuildText
    name: "general",
    threads: {
      async create(opts) {
        const t = makeChannel(`t${next++}`, {
          type: opts.type,
          name: opts.name,
          archived: false,
          isThread: () => true,
          parentId: "c-general",
          added: [],
          members: { add: async (uid) => void t.added.push(uid) },
          async setArchived(v) { t.archived = v; },
          async delete() {},
        });
        threadsMade.push({ ...opts, id: t.id });
        return t;
      },
    },
  });
  const dmChannels = new Map();
  const dmFor = (uid) => dmChannels.get(uid) ?? (dmChannels.set(uid, makeChannel(`dm-${uid}`, { type: 1 })), dmChannels.get(uid));
  const client = {
    user: { id: "bot" },
    options: { intents: { has: () => true } },
    on: (ev, fn) => events.on(ev, fn),
    emit: (ev, ...a) => events.emit(ev, ...a),
    guilds: { cache: new Map([["g1", guild]]), fetch: async () => guild },
    channels: { fetch: async (id) => channels.get(id) ?? makeChannel(id) },
    users: { fetch: async (id) => ({ id, username: id, send: (p) => dmFor(id).send(p) }) },
  };
  /** A message from `uid`, as discord.js would deliver it. */
  const message = (uid, content, { channel = text, mentionsBot = false, guild: inGuild = true } = {}) => {
    const msg = {
      id: `in${next++}`,
      author: { id: uid, bot: false, createDM: async () => dmFor(uid) },
      content,
      guildId: inGuild ? "g1" : null,
      channelId: channel.id,
      channel,
      webhookId: null,
      system: false,
      pinned: false,
      createdTimestamp: Date.now(),
      deleted: false,
      reactions: [],
      replies: [],
      mentions: { has: (u) => mentionsBot && u.id === "bot" },
      async delete() { msg.deleted = true; },
      async react(e) { msg.reactions.push(e); },
      async reply(p) { msg.replies.push(p); },
    };
    return msg;
  };
  return { client, channels, posts, text, threadsMade, dmFor, message, events };
}

function setup({ ai = {}, admins, extraModules = [], seerr } = {}) {
  const cfg = fakeConfig({
    ...(seerr ? { seerr: { url: seerr, apiKey: "k", attributeUsers: false } } : {}),
    ai: {
      url: owui.url,
      apiKey: "sk-test",
      model: "gpt-oss:120b",
      memberTools: ["server:mcp:arr-safe"],
      adminTools: ["server:mcp:arr"],
      fixTools: ["server:mcp:arr-safe"],
      timeoutSeconds: 5,
      maxParallel: 2,
      idleMinutes: 30,
      hourlyLimit: 30,
      stallFixes: true,
      ...ai,
    },
  });
  const store = new Store(cfg.dataDir);
  const d = fakeDiscord({ admins });
  const ctx = { cfg, store, client: d.client, services: buildServices(cfg), access: new Access(cfg), bus: new EventEmitter(), hooks: {} };
  const help = [
    { usage: "/request movie", description: "Ask for a movie" },
    { usage: "/admin redownloads overview", description: "Admin: redownload settings", gate: "admin" },
  ];
  const mod = aiHelperModule(() => help)(ctx);
  const others = extraModules.map((f) => f(ctx));
  return { cfg, store, ctx, mod, others, ...d };
}

const textOf = (posts, channelId) => posts.filter((p) => p.channelId === channelId && !p.deleted).map((p) => p.content);
const ask = (env, question, userId = "u1") => {
  const i = fakeInteraction({ options: { question }, userId });
  return env.mod.commands[0].execute(i).then(() => i);
};

// ---- pieces ----------------------------------------------------------------

test("format: chunks long answers, names tools nicely, summarises arguments, strips reasoning", () => {
  const long = Array.from({ length: 60 }, (_, k) => `Line ${k} ${"x".repeat(50)}`).join("\n");
  const parts = chunk(long);
  assert.ok(parts.length >= 2 && parts.every((p) => p.length <= 1900));
  assert.equal(parts.join("\n"), long);
  assert.equal(friendlyTool("radarr-safe_delete_movie", ["radarr-safe", "radarr"]), "Delete movie");
  assert.equal(friendlyTool("seerr_createRequest", ["seerr"]), "Create request");
  assert.equal(argSummary('{"movieId":7,"deleteFiles":true,"__approval__":{"required":true}}'), "movieId: 7 · deleteFiles: true");
  assert.equal(clean("<think>hmm</think>Hello"), "Hello");
  const withConfirm = renderAnswer({ text: "Replace it?\n[[confirm]]", convId: "c1" });
  assert.equal(withConfirm[0].content, "Replace it?");
  assert.deepEqual(json(withConfirm[0].components[0]).components.map((b) => b.custom_id), ["ai:yes:c1", "ai:no:c1"]);
  assert.equal(renderAnswer({ text: "", convId: "c1", didSomething: true })[0].content, "✅ Done.");
});

test("prompt: members get no-jargon rules and no admin commands; admins get both; fix results parse", () => {
  const help = [{ usage: "/request movie", description: "Ask for a movie" }, { usage: "/admin x", description: "Admin thing", gate: "admin" }, { usage: "/ask", description: "this" }];
  const member = systemPrompt({ server: "S", asker: { id: "1", name: "Al", isAdmin: false, plexUsername: "alplex", seerrUserId: 4 }, where: "thread", help });
  assert.match(member, /never Radarr, Sonarr, Seerr/);
  assert.match(member, /Their Plex username is alplex/);
  assert.match(member, /Their Seerr user ID is 4/);
  assert.match(member, /`\/request movie`/);
  assert.doesNotMatch(member, /\/admin x|`\/ask`/);
  assert.match(member, /\[\[confirm\]\]/);
  const admin = systemPrompt({ server: "S", asker: { id: "2", name: "Bo", isAdmin: true }, where: "dm", help, extra: "No 18+ stuff." });
  assert.match(admin, /one of the server admins/);
  assert.match(admin, /`\/admin x`/);
  assert.match(admin, /House rules from the admins:\nNo 18\+ stuff\./);
  assert.deepEqual(parseFix("did things\n**RESULT: fixed - started a new search.**"), { fixed: true, summary: "started a new search." });
  assert.deepEqual(parseFix("RESULT: not fixed — nothing out there"), { fixed: false, summary: "nothing out there" });
  assert.equal(parseFix("no marker here").fixed, false);
});

test("fallback hints, mention stripping, and the 'Ask the helper' button only when the AI is on", () => {
  assert.deepEqual(commandHints("the audio is broken on dune"), ["`/redownload start` swaps a bad file for a fresh copy"]);
  assert.match(commandHints("can you add the new batman movie")[0], /\/request movie/);
  assert.equal(stripMention("<@bot> hi  <@!bot> there", "bot"), "hi there");
  assert.equal(stripMention("<@bot> two things:\n1. dune\n2. alien", "bot"), "two things:\n1. dune\n2. alien");
  assert.deepEqual(askHelperRow(fakeConfig(), "x"), []);
  const row = askHelperRow(fakeConfig({ ai: {} }), "find dune please");
  const id = json(row[0]).components[0].custom_id;
  assert.match(id, /^ai:ask:/);
  assert.equal(askPrompts.get(id.split(":")[2]), "find dune please");
});

test("welcome post mentions /ask only when the AI helper is on", () => {
  const on = renderPost("welcome", DEFAULT_POSTS.welcome, { server: "S", ai: true }).embeds.map((e) => e.toJSON().description).join("\n");
  assert.match(on, /Not sure how to do something\?\*\* Just ask me in plain words: use `\/ask`, DM me, or @mention me/);
  const off = renderPost("welcome", DEFAULT_POSTS.welcome, { server: "S" }).embeds.map((e) => e.toJSON().description).join("\n");
  assert.doesNotMatch(off, /\/ask|\{ask\}/);
});

// ---- conversations ---------------------------------------------------------

test("/ask: private answer, member tools, the bot's instructions, and follow-ups continue the same chat", async () => {
  const env = setup();
  const i = await ask(env, "hello there");
  assert.equal(i.log[0].type, "defer");
  assert.match(i.last().content, /^Echo: hello there \(turn 1\)$/);
  const first = owui.state.completions[0];
  assert.deepEqual(first.tool_ids, ["server:mcp:arr-safe"]);
  assert.equal(first.stream, true);
  assert.equal(first.parent_id, undefined);
  assert.match(first.messages[0].content, /You are the helper for "Test Server".*\n.*Name-u1 \(Discord ID u1\)/);
  assert.deepEqual(Object.keys(first.background_tasks).sort(), ["follow_up_generation", "tags_generation"], "no title_generation key, so the title sticks");
  const chat = [...owui.state.chats.values()][0];
  assert.equal(chat.title, "Discord · Name-u1 · ask · hello there");
  assert.match(chat.params.system, /You are the helper/, "kept with the chat for resumed replies");

  const i2 = await ask(env, "and again");
  assert.match(i2.last().content, /\(turn 2\)/);
  assert.equal(owui.state.chats.size, 1);
  assert.equal(owui.state.completions[1].parent_id, owui.state.completions[0].id);
});

test("admins get the full tool set", async () => {
  const env = setup();
  await ask(env, "hi", "admin1");
  assert.deepEqual(owui.state.completions[0].tool_ids, ["server:mcp:arr"]);
  assert.match(owui.state.completions[0].messages[0].content, /one of the server admins/);
});

test("DMs: 'Thinking…' then the answer as a new message; strangers are turned away", async () => {
  const env = setup();
  const dm = env.dmFor("u1");
  env.client.emit("messageCreate", env.message("u1", "what's new?", { channel: dm, guild: false }));
  await until(() => textOf(env.posts, dm.id).some((t) => t.startsWith("Echo")));
  const all = env.posts.filter((p) => p.channelId === dm.id);
  assert.equal(all[0].content, "💭 Thinking…");
  assert.equal(all[0].deleted, true, "the note goes away so the answer arrives as a fresh message");
  assert.deepEqual(textOf(env.posts, dm.id), ["Echo: what's new? (turn 1)"]);
  assert.ok(dm.typing >= 1);

  const sdm = env.dmFor("stranger");
  env.client.emit("messageCreate", env.message("stranger", "hi", { channel: sdm, guild: false }));
  await until(() => textOf(env.posts, sdm.id).length);
  assert.match(textOf(env.posts, sdm.id).at(-1), /only help members/);
  assert.equal(owui.state.completions.length, 1);
});

test("@mention: moves into a private thread only they (and admins) see; follow-ups there continue; others are ignored", async () => {
  const env = setup();
  const msg = env.message("u1", "<@bot> can you request dune?", { mentionsBot: true });
  env.client.emit("messageCreate", msg);
  const thread = await until(() => env.threadsMade[0] && env.channels.get(env.threadsMade[0].id));
  await until(() => textOf(env.posts, thread.id).some((t) => t.includes("Done!")));
  assert.equal(env.threadsMade[0].type, 12, "private thread");
  assert.equal(env.threadsMade[0].invitable, false);
  assert.match(env.threadsMade[0].name, /^💬 Name-u1: can you request dune\?/);
  assert.deepEqual(thread.added, ["u1"]);
  assert.equal(msg.deleted, true, "the question doesn't stay in the open channel");
  const texts = textOf(env.posts, thread.id);
  assert.match(texts[0], /💬 \*\*Name-u1\*\* asked:\n>>> can you request dune\?/);
  assert.match(texts[1], /^<@u1> Done! I've asked for \*\*Dune \(2021\)\*\*\./);
  const answer = env.posts.find((p) => p.channelId === thread.id && p.content.startsWith("<@u1>"));
  assert.deepEqual(answer.allowedMentions, { users: ["u1"] });

  // A follow-up in the thread, no mention needed.
  env.client.emit("messageCreate", env.message("u1", "thanks!", { channel: thread }));
  await until(() => textOf(env.posts, thread.id).some((t) => t.includes("Echo: thanks! (turn 2)")));
  // Someone else (an admin) chatting in the thread doesn't wake the AI.
  env.client.emit("messageCreate", env.message("admin1", "all good?", { channel: thread }));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(owui.state.completions.length, 2);
});

test("approvals: Open WebUI pauses a risky call → Go ahead / Don't buttons; only the owner or an admin can press them", async () => {
  const env = setup();
  owui.state.approvals = true;
  const i = await ask(env, "please delete dune", "admin1");
  const last = i.last();
  assert.match(last.content, /✋ \*\*This needs your OK first:\*\* Delete movie\n-# movieId: 7 · deleteFiles: true/);
  const ids = json(last.components[0]).components.map((b) => b.custom_id);
  assert.match(ids[0], /^ai:approve:/);

  const stranger = fakeInteraction({ customId: ids[0], userId: "u9" });
  stranger.message = { content: last.content, flags: { has: () => true } };
  await env.mod.components.ai(stranger);
  assert.match(stranger.last().content, /someone else's conversation/);

  const b = fakeInteraction({ customId: ids[0], userId: "admin1" });
  b.message = { content: last.content, flags: { has: () => true } };
  b.followUp = async (p) => (b.log.push({ type: "followUp", p }), { id: "f1" });
  b.webhook = { editMessage: async (_id, p) => b.log.push({ type: "webhookEdit", p }) };
  await env.mod.components.ai(b);
  assert.match(b.log[0].p.content, /-# You chose: ✅ Go ahead$/);
  assert.deepEqual(b.log[0].p.components, []);
  const answers = b.log.filter((l) => l.type === "followUp" || l.type === "webhookEdit").map((l) => l.p.content);
  assert.equal(answers.at(-1), "Deleted it.");
  assert.ok(owui.state.calls.some((c) => c.path.endsWith("/resolve") && c.body.action === "approve"));
});

test("moving on without answering an approval cancels it", async () => {
  const env = setup();
  owui.state.approvals = true;
  await ask(env, "please delete dune", "admin1");
  const i = await ask(env, "never mind", "admin1");
  assert.match(i.last().content, /Echo: never mind/);
  assert.ok(owui.state.calls.some((c) => c.path.endsWith("/resolve") && c.body.action === "reject"));
});

test("confirmations: [[confirm]] becomes Yes / No, and Yes is sent back as their answer", async () => {
  const env = setup();
  const dm = env.dmFor("u1");
  env.client.emit("messageCreate", env.message("u1", "please confirm", { channel: dm, guild: false }));
  const q = await until(() => env.posts.find((p) => p.channelId === dm.id && p.components?.length));
  assert.equal(q.content, "Should I replace the file for **Dune (2021)**?");
  const yes = json(q.components[0]).components[0].custom_id;
  const b = fakeInteraction({ customId: yes, userId: "u1" });
  b.message = { content: q.content, flags: { has: () => false } };
  b.channel = dm;
  await env.mod.components.ai(b);
  await until(() => textOf(env.posts, dm.id).some((t) => t.startsWith("Echo: Yes, go ahead.")));
});

test("when Open WebUI is down or slow, members get a friendly note and the commands that might help", async () => {
  const env = setup({ ai: { timeoutSeconds: 1 } });
  owui.state.down = true;
  let i = await ask(env, "the audio is broken on dune");
  assert.match(i.last().content, /offline right now[\s\S]*`\/redownload start`/);
  owui.state.down = false;
  owui.state.delayMs = 1500;
  i = await ask(env, "can you add batman");
  assert.match(i.last().content, /took me too long[\s\S]*`\/request movie`/);
  owui.state.delayMs = 0;
});

test("a model error shows a short apology, not a stack trace", async () => {
  const env = setup();
  const i = await ask(env, "boom");
  assert.match(i.last().content, /Something went wrong while I was working on that/);
});

test("hourly limit for members; admins aren't limited", async () => {
  const env = setup({ ai: { hourlyLimit: 2 } });
  await ask(env, "one");
  await ask(env, "two");
  const third = await ask(env, "three");
  assert.match(third.last().content, /You've asked me a lot this hour\. Try again in \d+ minutes?/);
  assert.equal(owui.state.completions.length, 2);
  for (const q of ["a", "b", "c"]) await ask(env, q, "admin1");
  assert.equal(owui.state.completions.length, 5);
});

test("'Ask the helper' button hands the AI what they were trying to do", async () => {
  const env = setup();
  const row = askHelperRow(env.cfg, 'I searched for the movie "dnue" with /request and nothing came up.');
  const b = fakeInteraction({ customId: json(row[0]).components[0].custom_id, userId: "u1" });
  await env.mod.components.ai(b);
  assert.equal(b.log[0].type, "defer");
  assert.equal(owui.state.completions[0].user_message.content, 'I searched for the movie "dnue" with /request and nothing came up.');
  assert.ok(b.last().content);
});

test("quiet conversations are forgotten and their threads archived", async () => {
  const env = setup();
  env.client.emit("messageCreate", env.message("u1", "<@bot> hi", { mentionsBot: true }));
  const thread = await until(() => env.threadsMade[0] && env.channels.get(env.threadsMade[0].id));
  await until(() => textOf(env.posts, thread.id).some((t) => t.includes("Echo")));
  await env.mod.sweep();
  assert.equal(thread.archived, false, "still active");
  const all = env.store.kvGet("ai.conversations");
  for (const c of Object.values(all)) c.lastActivityAt -= 31 * 60_000;
  env.store.kvSet("ai.conversations", all);
  await env.mod.sweep();
  assert.equal(thread.archived, true);
  assert.deepEqual(env.store.kvGet("ai.conversations"), {});
  // Writing in the old thread starts a fresh conversation there.
  env.client.emit("messageCreate", env.message("u1", "back again", { channel: thread }));
  await until(() => textOf(env.posts, thread.id).some((t) => t.includes("Echo: back again (turn 1)")));
  assert.equal(owui.state.chats.size, 2);
});

test("commands-only channels leave @mentions (the AI moves them) and the AI's threads alone", async () => {
  const env = setup({ extraModules: [commandsOnly] });
  env.store.kvSet("commandsOnly", { channels: { "c-general": { enabledAt: 0, by: "admin1" } } });
  const plain = env.message("u1", "hello everyone");
  env.client.emit("messageCreate", plain);
  await until(() => plain.deleted);
  const mention = env.message("u1", "<@bot> request dune", { mentionsBot: true });
  env.client.emit("messageCreate", mention);
  const thread = await until(() => env.threadsMade[0] && env.channels.get(env.threadsMade[0].id));
  await until(() => textOf(env.posts, thread.id).some((t) => t.includes("Done!")));
  const inThread = env.message("u1", "thanks", { channel: thread });
  env.client.emit("messageCreate", inThread);
  await until(() => textOf(env.posts, thread.id).some((t) => t.includes("Echo: thanks")));
  assert.equal(inThread.deleted, false);
});

test("a Seerr request the AI makes is handed to the request tracker for the person who asked", async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url.startsWith("/api/v1/request")) return res.end(JSON.stringify({ results: requests }));
    res.end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const env = setup({ seerr: `http://127.0.0.1:${server.address().port}` });
    const made = [];
    env.ctx.bus.on("ai-request-made", (e) => made.push(e));
    // Someone else's website request from the same minute, and the AI's own.
    requests.push({ id: 900, type: "movie", createdAt: new Date().toISOString(), media: { tmdbId: 111 } });
    requests.push({ id: 501, type: "movie", createdAt: new Date().toISOString(), media: { tmdbId: 438631 } });
    requests.push({ id: 400, type: "movie", createdAt: new Date(Date.now() - 3600_000).toISOString(), media: { tmdbId: 438631 } });
    await ask(env, "please request dune");
    await until(() => made.length);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(made.map((e) => [e.request.id, e.discordUserId]), [[501, "u1"]]);
    // A plain chat doesn't go looking.
    await ask(env, "thanks");
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(made.length, 1);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("a model made in Open WebUI: its attached tools are used unless AI_*_TOOL_IDS say otherwise", async () => {
  owui.state.modelTools["plex-assistant"] = ["server:mcp:radarr", "server:mcp:seerr"];
  // Nothing set: everyone gets the model's own tools.
  let env = setup({ ai: { model: "plex-assistant", memberTools: [], adminTools: [], fixTools: [] } });
  env.mod.start();
  env.mod.stop();
  await until(() => env.mod.helper.toolsFor({ where: "dm", admin: false }).length);
  await ask(env, "hi");
  await ask(env, "hi", "admin1");
  assert.equal(owui.state.completions[0].model, "plex-assistant");
  assert.deepEqual(owui.state.completions[0].tool_ids, ["server:mcp:radarr", "server:mcp:seerr"]);
  assert.deepEqual(owui.state.completions[1].tool_ids, ["server:mcp:radarr", "server:mcp:seerr"]);
  assert.deepEqual(env.mod.helper.toolsFor({ where: "fix", admin: true }), ["server:mcp:radarr", "server:mcp:seerr"]);

  // Safer copies for members; admins keep the model's set.
  owui.state.completions.length = 0;
  env = setup({ ai: { model: "plex-assistant", memberTools: ["server:mcp:radarr-safe"], adminTools: [], fixTools: [] } });
  env.mod.start();
  env.mod.stop();
  await until(() => env.mod.helper.toolsFor({ where: "dm", admin: true }).length === 2);
  await ask(env, "hi");
  await ask(env, "hi", "admin1");
  assert.deepEqual(owui.state.completions[0].tool_ids, ["server:mcp:radarr-safe"]);
  assert.deepEqual(owui.state.completions[1].tool_ids, ["server:mcp:radarr", "server:mcp:seerr"]);
  assert.deepEqual(env.mod.helper.toolsFor({ where: "fix", admin: true }), ["server:mcp:radarr-safe"]);

  // A plain base model has no attached tools: only the lists count.
  env = setup({ ai: { memberTools: [], adminTools: [], fixTools: [] } });
  env.mod.start();
  env.mod.stop();
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(env.mod.helper.toolsFor({ where: "dm", admin: true }), []);
});

