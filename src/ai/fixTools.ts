/**
 * Two fix tools for admins and the AI's background jobs (stuck downloads,
 * /report triage): fix_subtitles (through Bazarr, from the subtitles module)
 * and flag_bad_file (asks the admins to OK replacing a file, through the
 * automations). Neither deletes anything by itself. They're only offered when
 * the module behind them is running.
 */
import type { Hooks } from "../core/module.js";
import { ToolError, type ExtraTool } from "./tools.js";

const where = {
  ref: { type: "string", description: "The title's ref from find_title, e.g. movie/438631 or show/1399." },
  season: { type: "integer", description: "Shows: the season." },
  episode: { type: "integer", description: "Shows: the episode." },
};
const int = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : Number(v));

export function fixTools(hooks: Hooks): ExtraTool[] {
  return [
    {
      name: "fix_subtitles",
      adminOnly: true,
      action: true,
      description:
        "Fix subtitles for a movie or one episode: problem 'missing' finds and downloads them, 'wrong' throws away the current file (never used again) and gets another, 'sync' re-times them to the sound. Language: a name or 2-letter code (default: the server's).",
      inputSchema: {
        type: "object",
        properties: {
          ...where,
          problem: { type: "string", enum: ["missing", "wrong", "sync"] },
          language: { type: "string", description: "e.g. English, es. Leave out for the server's default." },
        },
        required: ["ref", "problem"],
      },
      run: async (a) => {
        if (!hooks.subtitleFix) throw new ToolError("Subtitles aren't set up on this server (no Bazarr).");
        const problem = String(a.problem);
        if (problem !== "missing" && problem !== "wrong" && problem !== "sync") throw new ToolError("problem is missing, wrong or sync.");
        return hooks.subtitleFix({
          ref: String(a.ref),
          season: int(a.season),
          episode: int(a.episode),
          problem,
          language: a.language ? String(a.language) : undefined,
        });
      },
    },
    {
      name: "flag_bad_file",
      adminOnly: true,
      action: true,
      description:
        "The file on Plex is bad (wrong language, won't play, cut off, wrong movie, a camera copy…): ask the admins to OK replacing it. Nothing is deleted until an admin says yes; then the release is blocklisted, the file deleted and a better copy searched for. For shows, give the season and episode.",
      inputSchema: {
        type: "object",
        properties: { ...where, reason: { type: "string", description: "What's wrong with it, in plain words, e.g. 'only has German audio'." } },
        required: ["ref", "reason"],
      },
      run: async (a) => {
        if (!hooks.flagBadFile) throw new ToolError("Replacing files isn't set up on this server (the automations need Radarr/Sonarr API keys).");
        return hooks.flagBadFile({ ref: String(a.ref), season: int(a.season), episode: int(a.episode), reason: String(a.reason ?? "").slice(0, 300) });
      },
    },
  ];
}
