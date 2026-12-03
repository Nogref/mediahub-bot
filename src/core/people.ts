/**
 * People the bot works for. Most are Discord members (a numeric user ID);
 * people who only use the Open WebUI website have an ID like "web:<account>".
 * Anything that @mentions, pings or DMs someone goes through these helpers, so
 * website people show up by name and nothing tries to reach them on Discord.
 */
export const WEB_PREFIX = "web:";

export const isWebUser = (id: string | null | undefined): boolean => Boolean(id && id.startsWith(WEB_PREFIX));

let webName: (id: string) => string | undefined = () => undefined;

/** The AI module tells us website people's names. */
export function setWebNames(fn: (id: string) => string | undefined) {
  webName = fn;
}

/** "<@123>" for Discord members; "**Alice** (website)" for website people. */
export function mention(id: string): string {
  if (!isWebUser(id)) return `<@${id}>`;
  return `**${(webName(id) ?? "a website user").replace(/\*/g, "")}** (website)`;
}

/** The IDs Discord can actually ping (for allowedMentions). */
export const pingable = (...ids: Array<string | undefined>): string[] => ids.filter((x): x is string => Boolean(x) && !isWebUser(x));

/** Was this (stand-in) interaction started from a card on the website? Those cards can be edited forever. */
export const onWebsite = (i: unknown): boolean => Boolean((i as { isWebCard?: () => boolean } | undefined)?.isWebCard?.());
