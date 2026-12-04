/**
 * The feature list. Each entry is independent: remove a line (and its file)
 * to drop that feature. Factories return null when their service isn't
 * configured, so unconfigured features never register commands.
 */
import type { ModuleFactory } from "../core/module.js";
import { aurralAccounts } from "./aurralAccounts.js";
import { invites } from "./invites.js";
import { mediaRequests } from "./mediaRequests.js";
import { musicRequests } from "./musicRequests.js";
import { myRequests } from "./myRequests.js";
import { pings } from "./pings.js";
import { plexLink } from "./plexLink.js";
import { posts } from "./posts.js";
import { random } from "./random.js";
import { redownload } from "./redownload.js";
import { report } from "./report.js";
import { requestTracker } from "./requestTracker.js";
import { settings } from "./settings.js";
import { commandsOnly } from "./commandsOnly.js";
import { missing } from "./missing.js";
import { subtitles } from "./subtitles.js";
import { stats } from "./stats.js";
import { suggestions } from "./suggestions.js";
import { statusBoard } from "./statusBoard.js";
import { webhooks } from "./webhooks.js";
import { notifySettings } from "./notifySettings.js";
import { automations } from "./automations.js";

export const moduleFactories: ModuleFactory[] = [
  mediaRequests, // /request movie|series        → Seerr
  musicRequests, // /request album               → Lidarr / Aurral
  myRequests, //    /requests                    → your requests + live progress
  report, //        /report                      → Seerr issues, DM when fixed
  suggestions, //   /suggest + /admin suggestions … → ideas posted for 👍 votes, family-friendly
  commandsOnly, //  /setup commands-only          → removes non-command messages in chosen channels
  // Order matters for menus: /admin lists redownloads, then plex, then aurral;
  // /invite lists create/list/revoke before aurral.
  redownload, //    /redownload … + /admin redownloads … → members replace broken files themselves
  missing, //       /missing                      → members fill in missing episodes / movies that never downloaded
  subtitles, //     /subtitles                    → Bazarr: find, replace or re-time subtitles
  plexLink, //      /plex · /admin plex …         → confirms members are on the Plex server
  invites, //       /invite create|list|revoke   → Wizarr
  aurralAccounts, // /aurral · /invite aurral · /admin aurral link
  webhooks, //      POST /webhook/:service       → batched announcements + @mentions
  requestTracker, // live DM trackers for requests (also ones made on the Seerr website)
  statusBoard, //   live board, /setup statusboard, /status
  stats, //         /stats + /setup stats board
  random, //        /random movie                → Plex
  posts, //         /setup welcome|plezy|edit|reset, /plezy
  pings, //         /pings, /setup pings, ping-settings buttons
  notifySettings, // /notify (Discord, email, phone push) · /admin alerts
  automations, //   queue doctor, bad-file check, missing search, health watch · /admin auto
  settings, //      /setup channels|links|show
  // /help is added in src/index.ts because it lists everything above.
];

/**
 * What each feature is and what it needs, for the admin page ("off: needs Seerr").
 * Keyed by the factory's name. Features not listed need nothing.
 */
export const moduleInfo: Record<string, { label: string; needs?: string }> = {
  mediaRequests: { label: "Movie and show requests (/request)", needs: "Seerr (SEERR_URL, SEERR_API_KEY)" },
  musicRequests: { label: "Music requests (/request album)", needs: "Lidarr or Aurral" },
  myRequests: { label: "Your requests (/requests)", needs: "Seerr, Lidarr or Aurral" },
  report: { label: "Problem reports (/report)", needs: "Seerr" },
  suggestions: { label: "Suggestions (/suggest)" },
  commandsOnly: { label: "Commands-only channels" },
  redownload: { label: "Replace a broken file (/redownload)", needs: "Radarr, Sonarr or Lidarr with API keys" },
  missing: { label: "Missing episodes and movies (/missing)", needs: "Radarr or Sonarr with API keys" },
  subtitles: { label: "Subtitles (/subtitles)", needs: "Bazarr, and Radarr or Sonarr with API keys" },
  plexLink: { label: "Plex account links (/plex)", needs: "Plex (PLEX_URL, PLEX_TOKEN)" },
  invites: { label: "Invites (/invite)", needs: "Wizarr" },
  aurralAccounts: { label: "Music accounts (/aurral)", needs: "Aurral" },
  webhooks: { label: "Webhooks and announcements" },
  requestTracker: { label: "Request trackers", needs: "Seerr, Lidarr or Aurral" },
  statusBoard: { label: "Status board and checks", needs: "at least one service" },
  stats: { label: "Stats (/stats)" },
  random: { label: "Random movie (/random)", needs: "Plex" },
  posts: { label: "Welcome and info posts" },
  pings: { label: "Ping settings (/pings)" },
  notifySettings: { label: "Email and push choices (/notify)", needs: "email (SMTP_HOST…) or phone push (NTFY_…)" },
  automations: { label: "Automations (/admin auto)", needs: "Radarr/Sonarr API keys, Lidarr or Plex" },
  settings: { label: "Discord settings (/setup)" },
  aiHelper: { label: "AI helper and website tools", needs: "Open WebUI (OPENWEBUI_URL, OPENWEBUI_API_KEY, OPENWEBUI_MODEL)" },
  help: { label: "Help (/help)" },
};

/** Features switched off on the admin page (they stay off from the next start). */
export const DISABLED_KV = "admin.disabledModules";
