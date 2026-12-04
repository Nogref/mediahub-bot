/**
 * A stand-in Discord member for someone who only uses the Open WebUI website,
 * so the bot's commands run for them exactly as for a member: their own
 * requests, limits and cards. Admin checks see an admin when Open WebUI says
 * they're one. Anything that would DM them on Discord fails quietly (their
 * card on the website is where they see things).
 */
import type { Guild, GuildMember } from "discord.js";

export function websiteMember(guild: Guild, id: string, p: { name: string; admin: boolean }, adminRoleId?: string): GuildMember {
  const name = p.name || "Website user";
  const noDiscord = async () => {
    throw new Error("This person uses the website only (no Discord account).");
  };
  const user = {
    id,
    username: name,
    globalName: name,
    displayName: name,
    tag: name,
    bot: false,
    system: false,
    partial: false,
    toString: () => name,
    displayAvatarURL: () => "",
    avatarURL: () => null,
    send: noDiscord,
    createDM: noDiscord,
    fetch: async () => user,
  };
  const cache = {
    size: 0,
    has: (roleId: string) => p.admin && Boolean(adminRoleId) && roleId === adminRoleId,
    some: () => false,
    find: () => undefined,
    map: () => [],
    filter: () => cache,
    values: () => [][Symbol.iterator](),
  };
  const member = {
    id,
    user,
    guild,
    displayName: name,
    nickname: null,
    pending: false,
    partial: false,
    joinedTimestamp: null,
    roles: { cache, highest: undefined },
    permissions: { has: () => p.admin },
    toString: () => name,
    send: noDiscord,
    createDM: noDiscord,
  };
  return member as unknown as GuildMember;
}

/**
 * A stand-in Discord server for when the bot runs without Discord: just enough
 * for the bot's commands to run for website people (no channels, roles or members).
 */
export function websiteGuild(id: string, name: string): Guild {
  const empty = () => {
    const m = new Map();
    return Object.assign(m, { find: () => undefined, filter: () => new Map(), some: () => false, map: () => [], first: () => undefined });
  };
  const nothing = async () => {
    throw new Error("The bot is running without Discord.");
  };
  const guild = {
    id,
    name,
    available: true,
    memberCount: 0,
    ownerId: "",
    iconURL: () => null,
    members: { cache: empty(), fetch: nothing, me: null },
    channels: { cache: empty(), fetch: async () => null, create: nothing },
    roles: { cache: empty(), fetch: async () => null, everyone: { id, name: "@everyone" }, create: nothing },
    emojis: { cache: empty() },
    invites: { fetch: nothing, create: nothing },
    toString: () => name,
  };
  return guild as unknown as Guild;
}
