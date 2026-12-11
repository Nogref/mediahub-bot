# Automations

The bot fixes what's safe to fix on its own, then tells you what it did ("fix, then tell me"). Anything that would delete a file in your library waits for your OK. They need Radarr and/or Sonarr with API keys (the health watch also works with just Lidarr or Plex), and they run whether or not Discord is set up.

## Switching them and seeing what they did

All four are on by default; the `AUTO_*` settings choose the defaults, and these switch them while the bot runs (remembered across restarts):

| Command | What |
|---|---|
| `/admin auto status` | What each one does, whether it's on, and its last run |
| `/admin auto on` · `off` `which:…` | Switch one on or off |
| `/admin auto run which:…` | Run one now and show what it did (or, for the queue doctor, what it's keeping an eye on and when it'll step in) |
| `/admin auto approvals` | Bad files waiting for your OK, with **Replace** / **Keep** buttons |

These work on the [website](website.md) too, for Open WebUI admins ("auto status", "what's waiting for my OK?"). Reports go to the Discord log channel (`/setup channels redownload_log:#…`, or the admin channel) and by [email and push](notifications.md); a run that found nothing to do says nothing.

## Queue doctor

Every 10 minutes it looks over *everything* in Radarr's and Sonarr's download queues, not just members' requests.
- **Failed downloads**, and ones that can't be used (a sample, no video files, an `.exe`, password-protected): removed from the download client, that release blocklisted, and a new search started. It waits 15 minutes first, since Radarr/Sonarr often handle failures themselves.
- **Stalled downloads** (no seeds, no connections, or no progress for `AUTO_STALL_HOURS`, 6): the same.
- **Waiting for a manual import** because the release was matched by ID: imported, but only the files Radarr/Sonarr have nothing against.
- **Not an upgrade** for the copy you already have: the download is removed (the library copy stays) and the release blocklisted.
- **Anything else**: the [AI helper](ai-helper.md) gets one go first (`AUTO_AI_FALLBACK`), otherwise you get one note saying it needs a look.
- After `AUTO_MAX_TRIES` (3) fixes of the same title in a week, that title clearly keeps getting bad copies: the AI helper gets one go that week at choosing a clearly different one (another release group, usenet instead of torrent, a sensible size), told which releases failed. If it can't, or it fails again, the doctor stops and asks you, so a title that keeps failing can't loop forever. It never touches files in the library, and it coordinates with the request trackers' own stall fixer so they don't both act on one title.

## Working with Cleanuparr

If [Cleanuparr](https://github.com/Cleanuparr/Cleanuparr) cleans your download queue, let it, and turn the queue doctor off (`AUTO_QUEUE_DOCTOR=false`, or `/admin auto off which:Queue doctor`). It talks to the download client directly, so it knows which torrents are private (and can leave them alone), strikes downloads over time and blocks malware file by file. Two tools fixing one queue would act on the same downloads; the bot warns in its log at start-up if both are on.

[Point Cleanuparr at the bot](webhooks.md#cleanuparr-if-it-cleans-your-queue) and it listens instead of fixing:
- **A download removed** (failed import, stalled, malware…): the bot works out which movie or episodes it was for from Radarr/Sonarr's history, and the request tracker tells the member the copy was a dud and another is being found (at most twice a day), instead of looking stuck. You get one admin notice with the reason.
- **The same title removed `AUTO_MAX_TRIES` (3) times in a week**: the [AI helper](ai-helper.md) gets one go that week at grabbing a clearly different copy, told which releases failed. If it can't, or it keeps failing, you're asked to have a look, once.
- **Strikes**: nothing is posted, but the title counts as being looked after for a couple of hours, so the request tracker's stall fixer waits.

The bot never removes, blocklists or searches anything for Cleanuparr's events: Cleanuparr has already done that (with its replacement search on).

## Bad-file check

After each import (Radarr/Sonarr webhooks trigger it, and it sweeps the import history every 30 minutes), it flags copies that are clearly wrong:
- a camera copy (CAM, telesync, telecine) recorded in a cinema;
- much shorter than the movie (under 75%) or episode (under 50%) should be: cut off, or a sample;
- no audio in the title's original language or one of `AUTO_GOOD_LANGUAGES` (English by default), e.g. a dub-only copy;
- empty or unreadable (a few MB, or no video track).

Before you're asked, the AI helper gives a **second opinion**: a different cut (theatrical, extended), a runtime that's listed wrongly or a mislabelled language can make a flagged file fine. If it says so, the flag is dropped and the log channel says why; if it agrees, its reason is added to the request.

Each one is posted with **Replace it** / **Keep it** buttons (Discord, `/admin auto approvals` on the website, and in the email/push when `BOT_PUBLIC_URL` is set). **Replace it** blocklists that release, deletes the file (into your recycling bin, if the app has one) and searches for a better copy. Links in emails only show a confirm page; nothing happens until you press the button on it. They're signed, work once and expire after 7 days.

## Missing search

Every `AUTO_MISSING_HOURS` (6), monitored episodes that aired over a day ago and monitored, released movies with no file get searched, at most `AUTO_MISSING_PER_RUN` (25) a run, each title backing off 1, 2, 4, then 7 days between searches so your indexers aren't hammered. The next report says which turned up.

When a title has been searched 4 times or more and still nothing has turned up, the AI helper looks for a setup problem rather than "nobody has a copy": a show's series type not matching how releases number episodes (anime, daily), unmonitored seasons, a different title in the releases, the wrong match, or every copy being rejected only by the quality profile. It fixes what's safe (monitoring, a search, grabbing a copy rejected only for quality) and otherwise says which setting to change. One show or movie at a time, two per run, and again after a month.

It works alongside `/missing` (where members ask for gaps themselves): this one quietly retries what's already monitored.

## Health watch

Every 5 minutes it checks Radarr/Sonarr/Lidarr's own health warnings (indexers failing, download client unreachable, root folder missing…), free disk space (under `AUTO_DISK_MIN_GB`, 50, or 5%), and Plex remote access dropping (once it has worked). A failing indexer or download client is re-tested first, which often clears it, and gets an hour before it's reported (they drop out briefly all the time); anything else is reported if it's still there on the next check. A problem counts as fixed once it's been gone for two checks in a row, and you hear when it is. One that keeps coming and going gets a single "keeps coming and going" note a day, and after that is only reported again if it stays down for 6 hours. While the health watch is on, it also takes over Radarr/Sonarr/Lidarr's own health webhooks, so those don't arrive twice. Services going up and down are the [status board](features.md#status-board)'s job, which also alerts by email and push.

## Where the AI helper steps in

Rules come first; the [AI helper](ai-helper.md) only gets a job where they run out, and each job runs once (per download, per title per week or month, per report):

| When | What it does |
|---|---|
| A download the queue doctor has no rule for | One go at fixing it; otherwise you get a note |
| A title the doctor has fixed, or Cleanuparr has removed, `AUTO_MAX_TRIES` times this week | Picks a clearly different copy |
| A title the missing search has tried 4+ times | Looks for a setup problem, fixes what's safe |
| A file the bad-file check flags | Second opinion before you're asked |
| A new [`/report`](features.md#requests-and-report) | First look: fixes subtitles, searches, or flags a bad file for your OK; otherwise leaves you what it found |
| A request stuck for a day (the request trackers, `AI_STALL_FIXES`) | One go at fixing it before you're told |

It works in the background with the admin look-up and fix tools, and it never deletes files or changes settings: replacing a file always comes to you as an approval. What it did shows up in the reports, and its conversations are saved in Open WebUI (titled with what they were about). `AUTO_AI_FALLBACK=false` turns all of these off except the stuck-request one (`AI_STALL_FIXES`).

## Settings

| Setting | Default | What |
|---|---|---|
| `AUTO_QUEUE_DOCTOR` · `AUTO_BAD_FILES` · `AUTO_MISSING_SEARCH` · `AUTO_HEALTH_WATCH` | `true` | Whether each starts out on |
| `AUTO_STALL_HOURS` | `6` | How long without progress counts as stalled |
| `AUTO_MAX_TRIES` | `3` | Fixes of one title per week before the doctor asks you instead |
| `AUTO_AI_FALLBACK` | `true` | Let the AI helper step in where the rules run out (see below) |
| `AUTO_GOOD_LANGUAGES` | `English` | Audio that's fine besides the title's original language |
| `AUTO_MISSING_HOURS` · `AUTO_MISSING_PER_RUN` | `6` · `25` | How often the missing search runs, and how many searches per run |
| `AUTO_DISK_MIN_GB` | `50` | Warn below this much free space (or 5%) |
| `BOT_PUBLIC_URL` | | Adds approve buttons to emails and pushes ([details](notifications.md#setting-it-up)) |
