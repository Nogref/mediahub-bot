/**
 * What the AI helper is asked to do for the automations and /report, in one
 * place. Each job runs in the background as its own conversation (Hooks.aiTask)
 * with the admin look-up and fix tools, and ends with a RESULT line (fixed /
 * not fixed) or, for second opinions, a VERDICT line. Rules always go first;
 * these are for where a rule has run out:
 *
 *  - pickRelease: the queue doctor (or Cleanuparr) removed a title's download
 *    AUTO_MAX_TRIES times this week: choose a clearly different copy.
 *  - missingCheck: the missing search has tried a title 4+ times with nothing
 *    found: look for a setup problem rather than "nobody has it".
 *  - secondOpinion: the bad-file check flagged a file: is it really bad?
 *  - reportTriage: someone used /report: fix it if it's fixable.
 *
 * None of them may delete files or change settings; replacing a file always
 * goes to the admins through flag_bad_file.
 */

const RULES = "Don't delete files, don't change any settings, quality profiles or indexers, and stick to this one title.";

export function pickRelease(j: { label: string; ref?: string; app: string; failed: string[]; tries: number; by?: string }): string {
  return [
    `**${j.label}** keeps getting stuck in ${j.app}: ${j.by ?? "the queue doctor"} has removed a failed or stalled download for it ${j.tries} times this week, and the latest one has been removed too.`,
    `Releases that failed: ${j.failed.map((r) => `"${r}"`).join(", ") || "(not recorded)"}.`,
    j.ref ? `Its ref: ${j.ref}.` : "Find its ref with find_title.",
    "Use list_releases to see every copy out there, then grab_release one that's clearly different from those that failed: another release group, the other protocol (usenet instead of torrent, or the reverse), a torrent with plenty of seeders, and a sensible size for the quality. Don't pick one that's rejected for being blocklisted or the wrong title.",
    RULES,
    "End with a line: RESULT: fixed - which copy you grabbed and why, or RESULT: not fixed - why nothing suitable is out there.",
  ].join("\n");
}

export function missingCheck(j: { label: string; ref?: string; app: string; tries: number; days: number }): string {
  return [
    `${j.app} has been searching for **${j.label}** ${j.tries} times over ${j.days} days and nothing has downloaded.`,
    j.ref ? `Its ref: ${j.ref}.` : "Find its ref with find_title.",
    "Look for a reason other than \"nobody has a copy\": title_status for its state, list_releases for what's out there and why each copy is rejected. Common causes: the show's series type (standard, anime, daily) doesn't match how releases number episodes; a season or episode isn't monitored; releases use a different title; the wrong movie or show was matched; every copy is rejected only by the quality profile.",
    "Fix what's safe: monitoring, a fresh search, or grabbing a copy that's rejected only for quality or score. If the fix is a setting only an admin should change, say exactly which one.",
    RULES,
    "End with a line: RESULT: fixed - what you did, or RESULT: not fixed - what's wrong and what an admin should change.",
  ].join("\n");
}

export function secondOpinion(j: { label: string; ref?: string; problems: string[]; release?: string; size: string }): string {
  return [
    `The bad-file check flagged the copy of **${j.label}** on Plex: ${j.problems.join("; ")}.`,
    `File: "${j.release ?? "?"}", ${j.size}.`,
    j.ref ? `Its ref: ${j.ref}.` : "",
    "Before the admins are asked to replace it, check whether it's really bad. It may be fine: a different cut or edition (theatrical, extended, director's), a runtime that's listed wrongly, a language that's mislabelled, a release whose name only looks like a camera copy. title_status shows the file and the title's details.",
    "Don't change anything.",
    "End with a line: VERDICT: bad - why, in a few words, or VERDICT: fine - why it's fine.",
  ]
    .filter(Boolean)
    .join("\n");
}

export function reportTriage(j: { label: string; ref: string; problem: string; details: string; season?: number; episode?: number }): string {
  const where = j.season ? ` (season ${j.season}${j.episode ? `, episode ${j.episode}` : ""})` : "";
  return [
    `A member reported a problem with **${j.label}**${where} on Plex. Type: ${j.problem}. They said: "${j.details}".`,
    `Its ref: ${j.ref}.`,
    "Handle it if you can:",
    "- Subtitles missing, wrong or out of sync: fix_subtitles.",
    "- The file is bad (wrong language, won't play, bad picture or sound, cut off, wrong movie or episode, a camera copy): check it with title_status, and if it's really bad, flag_bad_file so the admins can OK a replacement.",
    "- Episodes missing, or it isn't there at all: title_status, then search_again or follow its Next steps.",
    "- Anything else (a problem with their app, their connection, or something you can't check): don't guess, leave it to the admins.",
    RULES,
    'End with a line: RESULT: fixed - what you did, written for the member who reported it ("I found English subtitles…"), or RESULT: not fixed - what you found, for the admins. Flagging a file for the admins counts as not fixed.',
  ].join("\n");
}

/** The VERDICT line of a second opinion: bad (keep the flag) or fine (drop it). */
export function parseVerdict(text: string | undefined): { fine: boolean; why: string } | undefined {
  for (const line of (text ?? "").trim().split("\n").reverse()) {
    const m = /VERDICT:\s*(bad|fine)\s*[-—–:]*\s*(.*)$/i.exec(line.replace(/\*+/g, ""));
    if (m) return { fine: m[1]!.toLowerCase() === "fine", why: m[2]!.trim() };
  }
  return undefined;
}
