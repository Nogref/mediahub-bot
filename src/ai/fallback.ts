/**
 * When the AI can't answer (Open WebUI down, too slow, rate limit), point
 * people at the command that most likely does what they asked.
 */
const HINTS: Array<{ test: RegExp; line: string }> = [
  { test: /\b(missing|skip(ped)?|episode|season)\b/i, line: "`/missing` finds episodes missing from a show, or a movie that never showed up" },
  {
    test: /\b(broken|glitch|freez|stutter|audio|sound|subtitle|language|corrupt|quality|pixel|out of sync)\w*/i,
    line: "`/redownload start` swaps a bad file for a fresh copy",
  },
  { test: /\b(album|song|music|artist|track)s?\b/i, line: "`/request album` asks for music" },
  { test: /\b(add|get|request|download|want|watch|movie|film|show|series)\w*/i, line: "`/request movie` or `/request series` asks for something new" },
  { test: /\b(where|status|progress|when|eta|coming|arriv)\w*/i, line: "`/requests` shows how your requests are going" },
  { test: /\b(down|offline|not working|can'?t connect|buffer)\w*/i, line: "`/status` shows whether everything's up" },
];

export function commandHints(text: string, max = 2): string[] {
  const out: string[] = [];
  for (const h of HINTS) if (h.test.test(text) && !out.includes(h.line)) out.push(h.line);
  return out.slice(0, max);
}

export function offlineReply(reason: string, text: string): string {
  const hints = commandHints(text);
  return [
    reason,
    hints.length
      ? `Meanwhile, these commands might do it:\n${hints.map((h) => `• ${h}`).join("\n")}`
      : "Meanwhile, `/help` shows everything the commands can do.",
  ].join("\n");
}
