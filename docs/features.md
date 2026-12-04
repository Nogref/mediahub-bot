# Features

Everything members and admins can do, command by command, and how each feature behaves. The [AI helper](ai-helper.md), the [website](website.md), the [automations](automations.md) and [email and phone push](notifications.md) have pages of their own.

## Commands

| Command | Who | What it does |
|---|---|---|
| `/request movie <query>` | everyone | Search Seerr, pick a result, and it's requested and auto-approved (Radarr takes over) |
| `/request series <query>` | everyone | Same for TV (all seasons; Sonarr takes over) |
| `/request collection <query>` | everyone | A whole series of films (e.g. all of Harry Potter): shows which are on Plex, requested or missing, and one button requests the rest, each with its own live tracker |
| `/request album <query>` | everyone | Search Lidarr, then add the artist if needed, monitor the album and start a search. Falls back to Aurral |
| `/requests` | everyone | Your requests: the live tracker for each one on its way, and what landed recently |
| 🔔 **Notify me** | everyone | On any `/request` or search card, a title someone else already asked for has a **Notify me** button instead: it doesn't ask twice, it gives you your own live tracker for it |
| `/ask <question>` | everyone | Ask the [AI helper](ai-helper.md) in plain words (only you see the answer). Members can also DM the bot, or @mention it in a channel for a private thread. Only when the AI helper is set up |
| `/report <title> <problem> <details>` | everyone | Files a Seerr issue (video, audio, subtitles…) and DMs you when it's marked fixed |
| `/aurral [username]` | everyone | Your own Aurral music account: creates it and DMs you the login (works in Subsonic apps too), or shows your login if you have one |
| `/redownload start <title> <problem> [details] [season] [episode]` | everyone | Replace a broken movie, episode, whole season or album with a fresh copy. Shows the replacement first; you can pick a different copy |
| `/missing [title] [season]` | everyone | Episodes that aired but aren't on Plex, or a movie that never downloaded: pick it, and the bot finds and downloads it with a live tracker. On its own, shows your searches |
| `/subtitles <title> <problem> [season] [episode] [language]` | everyone | Through Bazarr: **missing** finds and downloads them, **wrong or bad** throws that file away (never used again) and gets another, **out of sync** re-times them to the sound. Needs `BAZARR_URL` |
| `/redownload status` | everyone | Your live redownload tracker(s), with Refresh/Cancel buttons, and how many you have left |
| `/suggest` | everyone | Share an idea in a short form. The bot posts it in the suggestions channel (after a family-friendly check) for others to 👍, and DMs you when an admin responds |
| `/plex` | everyone | Link your Plex account with one sign-in, or see/unlink the one you linked (your Plex sign-in isn't kept) |
| `/plezy` | everyone | Posts the Plezy guide **publicly** in the current channel (for "how do I watch?" questions) |
| `/pings` | everyone | Choose what the bot @-pings you about (Server status; plus Movies, TV and Music while announcements are on) |
| `/notify [send_to] [email] [push_topic] [test]` | everyone | Get your updates (request ready, download stuck, redownload done…) by Discord DM, email, phone push or all of them; `push_topic: new` makes a private ntfy topic. Only when [email or push](notifications.md) is set up |
| `/status` · `/stats` · `/random movie` · `/help` | everyone | Service check, library numbers, a random movie, a short guide to the bot |
| `/invite create [user] [name] [expiry] [uses]` | 🎟️ inviter | Creates a Wizarr invite. With `user:@someone`, the bot DMs them the link |
| `/invite list` · `/invite revoke` | 🎟️ inviter | Active invites (inviters see their own, admins all) and revoking them |
| `/invite aurral user:@x` | 🎟️ inviter | Makes an Aurral account for someone and DMs them the login |
| `/setup announcements mode:on\|off` | 🔒 admin | Post "new on Plex" announcements publicly, or not (**off** by default). Requesters get DMs either way |
| `/setup welcome` · `plezy` · `stats` · `pings` · `statusboard` | 🔒 admin | Posts (or moves) the welcome post, Plezy guide, stats board, ping panel or status board (`statusboard fresh:True` posts a new one) |
| `/setup edit post:…` · `/setup reset post:…` | 🔒 admin | Edit the welcome post or Plezy guide in a form; or restore the built-in text |
| `/setup help channel:#x` · `remove:True` | 🔒 admin | Posts the commands guide (what every member can use) as a message that stays, like the welcome post, and updates itself when commands change |
| `/setup commands-only channel:#x mode:on/off` | 🔒 admin | Members can use / commands in that channel, but anything else they type is removed (with a DM saying why) |
| `/setup channels` · `/setup links` · `/setup show` | 🔒 admin | Set channels and public links from Discord; show the current setup |
| `/admin redownloads overview` · `history [user]` | 🔒 admin | Settings, safety checks (recycling bins), what's running; recent redownloads |
| `/admin redownloads pause` · `resume` · `ban` · `unban` · `approvals` · `plexcheck` | 🔒 admin | Stop everyone or one member, require an admin to approve each redownload, or require a linked Plex account (off by default) |
| `/admin plex linked` · `/admin plex unlink user:@x` | 🔒 admin | Who's linked to which Plex account; unlink someone |
| `/admin suggestions top` · `review on/off` | 🔒 admin | Most-liked open ideas; or have every suggestion wait for an admin before it's posted |
| `/admin aurral link user:@x username:…` | 🔒 admin | Connect a member to an Aurral account they already have |
| `/admin web link account:… [member:@x]` · `unlink` · `linked` · `access` | 🔒 admin | Link an Open WebUI website account to a Discord member, or let Open WebUI accounts in without Discord ([details](website.md)) |
| `/admin auto status` · `on` · `off` · `run` · `approvals` | 🔒 admin | The [automations](automations.md): what each does and its last run, switch one on or off, run one now, and bad files waiting for your OK to replace |
| `/admin alerts [test]` | 🔒 admin | Where admin alerts go (Discord, email, phone push), with a test |

🎟️ = admins and the Inviter role. 🔒 = admins. Everything else is open to every member.

**Members never see `/setup` or `/admin` in their slash menu**: Discord only shows them to people with the *Manage Server* permission. To show them to a role without it, go to Server Settings → Integrations → the bot, and allow that role on those commands. The bot still checks the admin role itself either way. `/help` only lists what the person asking can use, grouped in plain language.

Search results and replies are ephemeral, so only the person who asked sees them and channels don't flood. A command only appears when its service is configured.

## Request trackers: how members hear about their requests

Nothing about a request is posted publicly. Whoever asked gets a **live tracker card in their DMs** that updates itself, with a **Refresh** button:

- **Movies and albums:** requested → finding a copy → downloading (progress bar and time left) → on Plex / in the music library.
- **TV shows:** one line per requested season, e.g. *Season 1: 8 of 10 on Plex ▰▰▰▰▰▰▰▰▱▱ · Season 2: ⬇️ 3 downloading*, plus seasons that haven't started yet with their date. It's done when every episode that has aired is on Plex; episodes still to air show up as they come out.
- **Not out yet** (a movie that isn't out to watch at home, a season that hasn't started): the card shows the expected date and the bot checks every few hours.
- **Waiting for approval** (requests made on the Seerr website when Seerr needs approval): the card says so. Declined requests end with a DM.
- When it's ready, the card turns green and they get a **short new DM** so their phone buzzes (or an email or phone push, if that's what they chose with [`/notify`](notifications.md)). The cards never mention Radarr, Sonarr, Seerr, Lidarr or Aurral.
- **Stalled:** if nothing has happened for 24 hours after it's out (no copy found, or a download stuck), the member gets a DM saying the admins know, and the admin log (`/setup channels redownload_log:#…`, or the admin channel) gets a note with what's missing and which app to check. The bot keeps watching. With the [AI helper](ai-helper.md) on, the AI gets one go at fixing it first. If it works, only the member hears ("it was stuck, so I took a look: …"). If it doesn't, or it's still stuck a day later, the admins get the usual note plus what the AI found.
- After `REQUEST_TRACK_DAYS` (30) it stops watching and tells both sides. For things that weren't out yet, the 30 days start on release day.
- **DMs closed:** the reply where they made the request keeps updating for 15 minutes, and `/requests` shows the same cards anytime. The "it's ready" message goes by email or push instead if they've set one up with `/notify`; otherwise, if announcements are on, it falls back to an @ in the announcements channel.

Where trackers come from:

- **`/request`** in Discord, including titles someone else already asked for.
- **The Seerr website or app:** every `REQUEST_RECONCILE_MINUTES` (10) the bot looks for new Seerr requests and sends a tracker to whoever made them, as long as they've added their Discord user ID in Seerr → Profile → Settings → Notifications. On the first check it also picks up their requests from the last 30 days that haven't arrived yet. `0` turns this off.
- **The AI helper:** when it makes a Seerr request for someone, they get the same tracker.
- **Requests from before this update** that hadn't arrived yet get a tracker once, shortly after the bot starts.

With `RADARR_*` and `SONARR_*` set, trackers show exact per-episode counts and download progress. Without them, they fall back to Seerr's view (per-season status and Seerr's download progress). Webhooks (Seerr, Tautulli, Radarr, Sonarr, Lidarr, Aurral) make a tracker check straight away instead of on its next pass.

## Status board

- On startup, the bot finds its board message in `STATUS_CHANNEL_ID`, or posts one if it's gone, and checks every configured service every 60 s. Each service gets a line with ✅ or ❌ and its latency in ms. A service only appears if it's configured.
- The colour is **green** when everything is up, **yellow** when something is slow (over `STATUS_SLOW_MS`) or just failed one check, and **red** when something is down.
- A service counts as *down* after `STATUS_FAIL_THRESHOLD` (2) failed checks in a row, so one blip doesn't trigger alerts. Going down or recovering posts a one-time heads-up in the status channel, e.g. "🔴 Lidarr is down (timeout)" or "🟢 Lidarr is back up (was down for 14 min)". Up/down state is stored, so a restart neither repeats nor misses a transition.
- **Rate limits:** the message is only edited when a service's state changes. When nothing changed, latencies and the timestamp refresh at most every `STATUS_REFRESH_MINUTES` (5).
- The message ID survives restarts (`/data/bot.db`). `/setup statusboard fresh:True` posts a new board and marks the old one as moved.

## Invites (Wizarr)

The bot only creates, lists and revokes invite links. Your friend opens the link and finishes Wizarr's own onboarding wizard in the browser.

- **Who:** admins, plus anyone with `INVITER_ROLE_ID`.
- **Inviter guardrails:** inviters' links are always single use and expire after at most `INVITER_EXPIRY_DAYS` (7). Each inviter can have at most `INVITER_MAX_ACTIVE` (3) active at once, and they only see and revoke their own. Admins have no limits and see everything, including who created each invite and who it's for.
- **`/invite create user:@bob`** DMs Bob the link with a short "here's how to join" note, and names the invite "bob" unless you give a `name`. If Bob has DMs from server members turned off, you get the link to pass along instead.
- **Names are bot-side nicknames.** Wizarr identifies invites by code, so the bot stores nickname ↔ code. `/invite revoke` accepts either, with autocomplete.
- **Expiry** can be 1 day, 7 days, 30 days or never, and **uses** can be single or unlimited. Those are the only options Wizarr's API has.
- Invites go to `WIZARR_SERVER_IDS` if set, otherwise to every verified Plex server in Wizarr.
- Every create and revoke is logged in the admin channel. Links themselves are never posted there.

## Ping settings

Four roles decide who gets @-pinged. They don't lock anything: requests, music and Aurral are open to everyone regardless. **Movies, TV and Music only appear while announcements are on** (`/setup announcements`); with them off, members can only pick Server status.

| Role | Pings you for |
|---|---|
| 🎬 Movies | New movies |
| 📺 TV | New episodes and shows |
| 🎵 Music | New albums |
| 📡 Server status | A service going down or coming back |

Members change theirs with the **🔔 Ping settings** button on the welcome post, or `/pings`. Either way they get private toggle buttons showing what's on. The bot creates the roles the first time they're needed, reusing roles with the same names or ones set via `ROLE_*_ID`. They're created mentionable so the bot can ping them without the "Mention Everyone" permission. `/setup pings channel:#…` posts a standalone panel if you want one outside the welcome post.

Opting out means *no pings*; the announcements stay visible. Requests you make yourself always come to you by DM. To keep album announcements out of the main channel, set a separate music channel with `/setup channels music_announcements:#…`.

## Posts and boards

All three are single messages that the bot keeps editing in place. It remembers where they are across restarts, and if one gets deleted it posts a fresh one on the next update. Place or move any of them with `/setup <name> channel:#…`.

- **Welcome post** (`/setup welcome`): what the server is and how to use it, with **🔔 Ping settings** and **📱 About Plezy** buttons. Pin it and make the channel read-only.
- **Plezy guide** (`/setup plezy`, optional): what Plezy is, why it beats the Plex app, how to start, and Download / Source buttons. **`/plezy`** posts the same guide publicly wherever it's typed, so anyone can answer "how do I watch?" in #general. A 1-minute cooldown per channel stops spam: a second `/plezy` within the minute gets a private copy instead.
- **Stats board** (`/setup stats`): the `/stats` numbers plus how much was requested from Discord this week. It's re-checked every `STATS_REFRESH_MINUTES` (30) and edited **only when a number changes**.

**Editing the text.** `/setup edit post:welcome` (or `post:plezy`) opens a form pre-filled with the current text: a title and up to four sections. It's plain Discord markdown: `**bold**`, `*italics*`, bullets, links. Tokens fill themselves in: `{server}` (server name), `{requests}` (your requests website), `{music}` or `{aurral}` (your music website) and `{relay}` (your Plezy relay, or "the default" if none). Set the addresses with `/setup links requests:https://… aurral:https://…` (or `REQUESTS_PUBLIC_URL` / `AURRAL_PUBLIC_URL`). A line containing `{requests}` or `{music}` is left out while that address isn't set, and the welcome post gets **Request on the web** and **Music** buttons once they are. Save, and the live post updates immediately. If the total goes over Discord's 6,000-character limit, your text is kept as a draft so the next `/setup edit` brings it back for trimming. `/setup reset` restores the built-in text. Posts also refresh themselves when you change links with `/setup links`, and once at startup (so new built-in text shows up after an update, unless you've edited it: `/setup reset post:welcome` picks up the new version).

## Aurral accounts

Aurral has no invite links, but its admin API can create users, so the bot does it:

- **`/aurral`**: makes the member's own account (username from their Discord name, or `username:` to choose) with a random password, and DMs them the address, username and password (in a spoiler). It also tells them how to change the password and how to listen in Subsonic apps, which use the same login. If their DMs are closed, the reply itself is private, so the login is shown there. One account per member; running it again just shows their username.
- **`/invite aurral user:@x`** (inviters): the same, on someone's behalf.
- **`/admin aurral link user:@x username:…`** (admin): connects someone who already had an Aurral account.
- **Forgotten passwords:** Aurral's API won't let an API key reset another user's password (it requires a recent sign-in by an admin), so an admin resets it in Aurral → Settings → Users.
- New accounts get Aurral's default permissions (Settings → Users → Default permissions).
- Set the address members see with `/setup links aurral:https://…`. Without it they get the internal address.

## `/requests` and `/report`

- **`/requests`** shows the live tracker card for your newest requests still on the way, a line each for the rest, and what landed in the last two weeks.
- **`/report`** autocompletes titles that are in the library, takes a problem type (video, audio, subtitles, other), a description and an optional season/episode, and files a **Seerr issue** under your Seerr user if your Discord ID is linked there. Admins see it in the admin channel and handle it in Seerr as usual. When it's marked **resolved**, the reporter gets a DM, either straight away via Seerr's *Issue Resolved* webhook or within `REQUEST_RECONCILE_MINUTES` from the bot's own check. If their DMs are closed, they get a mention in the announcements channel instead (only while announcements are on).
- **With the [AI helper](ai-helper.md)** (`AUTO_AI_FALLBACK`), each new report gets a first look straight away: missing, wrong or out-of-sync subtitles are fixed, missing episodes searched for, and a bad file is flagged for an admin to OK replacing it. If it fixed the problem, the reporter is told what was done and the Seerr issue is resolved (with a comment); if not, the admins get what it found, in the log channel and as a comment on the issue.

## Self-serve redownloads

Members fix broken files themselves instead of waiting for an admin. It's built to be hard to misuse and to never leave a title worse off.

**Setup (once):**
1. Add `RADARR_API_KEY` and `SONARR_API_KEY` (Lidarr is already set up for albums).
2. In Radarr, Sonarr and Lidarr, set a **Recycling Bin**: Settings → Media Management → File Management (show advanced). Without one the apps delete files permanently, so the bot refuses to redownload anything from that app. `/admin redownloads overview` shows a ✅ per app.
3. Make a private admin channel and run `/setup channels redownload_log:#that-channel` (falls back to the admin channel).
4. Optional, for later: `/admin redownloads plexcheck on` limits redownloads to members who've run `/plex`.

**Who can use it:** every member of your Discord server (limits, bans and pause still apply). Admins always can, without limits. With `/admin redownloads plexcheck on`, only members whose linked Plex account is on your server's share list can (re-checked every 6 hours, so removing someone in Plex locks them out). `/plex` works either way; when someone has linked, the log shows their Plex username. A Plex account can only be linked to one Discord member.

**Limits:** 2 per member per rolling 24 hours (a whole season counts as 2), 48 hours before the same title can be redone, 3 running at once server-wide. Anything that ends without changing a file (no release found, all downloads failed, cancelled, denied) is refunded. All of these are in `.env.example` (`REDOWNLOAD_*`).

**What happens:**
1. The member picks the title (autocomplete across Radarr, Sonarr and Lidarr) and a problem type, plus an optional description. For TV, a season is required; leaving the episode empty means the whole season.
2. The bot runs an interactive search in the app and keeps only releases the app rejected *purely* because a file already exists. So it never picks something your quality profile doesn't want, a blocklisted release, the same release as the current file, a sample or fake (too small), or a dead torrent. Seasons only take season packs; single episodes never do. Best quality first, then custom-format score, then seeders.
3. The member sees what's on Plex now vs. the replacement, and can **Pick a different release** from the top 10.
4. The app downloads it. **The old file stays playable the whole time.**
5. When the download is finished and the app says the *only* thing stopping the import is the existing file, the bot moves just the files the new download replaces to the recycling bin (for a season, only episodes actually in the pack) and the app imports the new one.
6. The old release is blocklisted so it's never grabbed again. The member gets a DM (or, while announcements are on, a mention in the announcements channel if DMs are closed). The bot doesn't announce the fresh copy as "new on Plex".

If a download fails, imports with a different problem or takes over 24 hours, it's removed and blocklisted, and the next release is tried (3 in total). The original is untouched until step 5. If the import doesn't happen within 20 minutes after the swap, the job goes to 🆘 **needs admin**: the log pings the admin role with where the old file is (recycling bin) and how to finish it (the app's Activity → Queue → Manual Import). Jobs survive bot restarts.

**What members see:** a tracker card in their DMs that updates itself as it goes: request received → found a fresh copy (quality, size) → downloading (progress bar and time left) → swapping in → ready to watch. It says when a copy didn't work out and another is being tried, and warns that the title can vanish from Plex for a minute during the swap. It has **Refresh** and **Cancel** buttons (Cancel asks first), and when it's done they get a fresh "ready to watch" message so their phone buzzes. It never mentions Radarr, Sonarr, torrents and so on. If their DMs are closed, the reply where they started it updates for the first 15 minutes, `/redownload status` shows the same live card anytime, and (while announcements are on) the final ping goes to the announcements channel.

**The log:** one message per redownload in the log channel, edited as it goes: who (Discord + Plex username), what, the problem and description, old vs. new release and a timeline. Buttons: **Cancel** (before the swap), **Approve / Deny** (approve-first mode), **Mark resolved** (needs admin) and **Ban requester**. The apps' own "manual interaction required" / "download failed" alerts for these downloads are kept out of the admin channel, since the log already covers them.

**Admin controls:** `/admin redownloads pause [reason]` / `resume`, `ban user [reason]` / `unban`, `approvals on|off` (each redownload waits for Approve; auto-denied after 24 hours), `plexcheck on|off` (require `/plex`; off by default), `history [user]`, `overview`.

## Missing episodes and movies

`/missing` fills gaps without an admin: a season that skipped an episode, or a movie that's been "monitored" for ages but never downloaded. Nothing is ever deleted, so there's no daily limit; each request is one season or one movie.

**What members see:** they start typing a title (shows that have gaps are marked *some missing*; only movies that never downloaded are listed). For a show with gaps in several seasons, they pick the season from a menu. The card lists just the episodes that have aired but aren't on Plex (and mentions any that haven't aired yet), with **Get all** or **Choose episodes**. Then the same kind of live DM tracker as redownloads: looking → downloading (progress bar, time left) → on Plex, per episode, with Refresh and Cancel. Movies that aren't out yet, seasons with nothing missing and titles not in the library at all (use `/request`) get a friendly explanation instead.

**What it does:** it marks the chosen episodes (or the movie) monitored, then asks Sonarr/Radarr to search. A season with nothing downloaded is searched as a season pack first; whatever that doesn't cover is searched episode by episode. It follows each grab through the download queue until it's imported.

**When nothing's out there in your quality profile:** rather than leave someone with nothing, the bot runs an interactive search for those episodes (or the movie) and accepts releases rejected *only* for quality or custom-format score. Wrong language, blocklisted, wrong title, size limits and so on are never accepted, and dead torrents and samples are skipped. It prefers 1080p, then 720p, then 4K, then SD, then healthier and smaller. For a whole missing season it tries one season pack first. Anything grabbed this way:
- is posted in the log as its own message, naming each episode, the quality and the exact release;
- gets the series or movie tagged **off-profile** in Sonarr/Radarr, so you can filter for them later. The tag isn't linked to any indexer, client or profile, so it changes nothing on its own;
- shows members a quiet "(720p copy)" note, with no jargon, and their final DM says it's that quality for now.

If upgrades are allowed in that quality profile, Sonarr/Radarr will usually replace it with your normal quality when one turns up, since the episode stays monitored.

**When something can't be found:** even in other qualities, the member is told plainly, and a short message goes to the redownload log (falling back to the admin channel) listing what couldn't be got and why (no release found, download disappeared, or downloaded but won't import after 30 minutes), plus where to look in Sonarr/Radarr. Members can't search the same title again for 6 hours after that; admins can.

**Shared switches:** pause, bans, approve-first and the Plex check under `/admin redownloads` apply to `/missing` too, and `/admin redownloads overview` lists searches in progress. One search per season at a time; at most 10 at once server-wide.

## Suggestions, and a chat-free server

`/suggest` lets members share ideas without anyone typing in a channel, so you can make the whole server read-only (handy if family members use it and you don't want them seeing everyone's banter).

**How it works:** the member fills in a short form (the idea, plus optional details). The bot checks it with a family-friendly filter, then posts it in your suggestions channel with a **👍** button. Tapping 👍 again takes the vote back, and the bot tells them which one happened. Admins press **🔒 Admins** on a post to set *Looking into it*, *Done* or *Not planned* with an optional note (the member gets a DM and the post updates; voting closes once it's done or declined), or to remove it without notifying anyone. Members can share up to 3 ideas a day; admins are unlimited.

**The filter:** Discord's AutoMod doesn't check messages the bot posts, so the bot runs its own check (swearing, slurs and sexual terms, including l33t-speak like `sh1t`). Caught text is never posted: the member can **Reword it** (their text comes back filled in) or **Send to admins**, for false alarms like a title such as *Moby Dick*. Those land in the admin channel flagged ⚠️, with **Post it** / **Don't post** buttons. `/admin suggestions review on` sends *every* suggestion there first. Display names that fail the check show as "A member".

**Setup:** `/setup channels suggestions:#suggestions`.

**Making the server chat-free:**
1. Where members should use commands (e.g. #general), run `/setup commands-only channel:#general mode:on`. Members can still type, so / commands work, but anything that isn't a command is removed straight away, and they get a friendly DM saying why (at most every 6 hours; a self-deleting note in the channel if their DMs are closed). Bots, admins, the server owner, system messages and pinned messages are never removed, and nothing from before you switched it on is touched. After a restart the bot cleans up what was posted while it was offline. It needs **Manage Messages** in those channels (the reply tells you if anything's missing). Turn **Create Threads** off for @everyone there too.
   Discord briefly shows a removed message before it's gone (usually well under a second), so also do step 4: AutoMod blocks swear words before they're ever shown.
   Good combo: a #commands channel that's commands-only, with `/setup help channel:#commands` posting the commands guide there (pin it). The guide shows only what everyone can use, and updates itself when the bot gets new commands. `/setup help remove:True` takes it down.
2. Channels nobody needs to type in at all (#start-here, #announcements, #suggestions): turn **Send Messages** off for @everyone. Make sure the bot itself can **Send Messages** and **Embed Links** in the suggestions, announcements and status channels.
3. If some people do want to chat: make a "Chat" role, let only that role see a chat channel, and don't give it to the people who shouldn't see it. They won't even know the channel exists.
4. For any channel where people can still type, turn on **AutoMod** (Server Settings → AutoMod, desktop only) with the *Commonly Flagged Words* lists set to block the message. It misses mild swearing, so add your own words too.
5. Anyone who shouldn't get DMs from other members can turn off *Allow direct messages from server members* in that server's privacy settings.

## Music in voice channels

Playing the library in voice channels is a separate bot now: **[Nogref/music-bot](https://github.com/Nogref/music-bot)** (`/play`, radio, lyrics, loop, seek, volume, and your friends' servers too). It uses its own Discord application, so the two never fight over a voice channel. Its settings (`SUBSONIC_URL`, `SUBSONIC_USER`, `SUBSONIC_PASSWORD`, `MUSIC_BITRATE`) moved there. This bot ignores them now, so you can delete them from its template, along with `MUSIC_IDLE_MINUTES`.
