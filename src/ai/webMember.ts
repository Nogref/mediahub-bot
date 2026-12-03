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
