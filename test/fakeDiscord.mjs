// A Discord double for the AI helper: a guild with members (one admin), a text channel that
// makes private threads, DMs, and messages as discord.js delivers them. Posts are recorded.
import { EventEmitter } from "node:events";

export /** A Discord double with a guild, text channels, private threads, DMs and members. */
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
      async sendTyping() {
        ch.typing++;
      },
      async send(p) {
        const payload = typeof p === "string" ? { content: p } : p;
        const post = { id: `m${next++}`, channelId: id, ...payload, deleted: false };
        posts.push(post);
        return {
          ...post,
          channelId: id,
          async delete() {
            post.deleted = true;
          },
          async edit(e) {
            Object.assign(post, e);
          },
        };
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
    channels: { cache: new Map() },
    roles: { cache: new Map() },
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
          async setArchived(v) {
            t.archived = v;
          },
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
      async delete() {
        msg.deleted = true;
      },
      async react(e) {
        msg.reactions.push(e);
      },
      async reply(p) {
        msg.replies.push(p);
      },
    };
    return msg;
  };
  return { client, channels, posts, text, threadsMade, dmFor, message, events };
}
