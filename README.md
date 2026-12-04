# MediaHub bot

A self-hosted helper for a Plex + Seerr + Radarr/Sonarr + Tautulli + Lidarr/Aurral + Wizarr stack. Friends request movies, shows and albums from Discord or the [Open WebUI website](#on-the-open-webui-website-too), get a live tracker that shows how each request is going (and a message when it's ready, by Discord DM, [email or phone push](#email-and-phone-push)), report broken files or replace them themselves, and pick what pings them. [Automations](#automations) quietly fix stuck downloads, flag bad files, fill in missing episodes and watch the apps' health, then tell you what they did. Admins get a live status board, and admins and trusted "Inviters" hand out Wizarr invites. Optionally, an [AI helper](#ai-helper-open-webui) answers plain-language questions ("can you add Dune?", "why isn't my show here yet?") through your own Open WebUI model.

Discord is one way in, not a requirement: the bot also [runs without Discord](#without-discord), for the website, email and phone push.

Two rules shape the design:

1. **The bot is a thin shell.** Seerr, Radarr, Sonarr, Lidarr, Aurral and Wizarr do all the work. If the bot is stopped, nothing in the media pipeline notices. The bot only keeps a small SQLite file: the status-board message ID, who requested what, invite nicknames, which Plex account each member linked (never their Plex sign-in), and the redownload log.
2. **No approval gates for movies and TV.** Every Discord member is trusted. Requests go to Seerr with its admin API key, so Seerr auto-approves them. There's no approval queue, admin confirmation or quota. (Self-serve *redownloads* are different: they delete files, so they have limits and an optional approve-first switch.)

## Commands

| Command | Who | What it does |
|---|---|---|
| `/request movie <query>` | everyone | Search Seerr, pick a result, and it's requested and auto-approved (Radarr takes over) |
| `/request series <query>` | everyone | Same for TV (all seasons; Sonarr takes over) |
| `/request collection <query>` | everyone | A whole series of films (e.g. all of Harry Potter): shows which are on Plex, requested or missing, and one button requests the rest, each with its own live tracker |
| `/request album <query>` | everyone | Search Lidarr, then add the artist if needed, monitor the album and start a search. Falls back to Aurral |
| `/requests` | everyone | Your requests: the live tracker for each one on its way, and what landed recently |
| 🔔 **Notify me** | everyone | On any `/request` or search card, a title someone else already asked for has a **Notify me** button instead: it doesn't ask twice, it gives you your own live tracker for it |
| `/ask <question>` | everyone | Ask the [AI helper](#ai-helper-open-webui) in plain words (only you see the answer). Members can also DM the bot, or @mention it in a channel for a private thread. Only when the AI helper is set up |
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
| `/notify [send_to] [email] [push_topic] [test]` | everyone | Get your updates (request ready, download stuck, redownload done…) by Discord DM, email, phone push or all of them; `push_topic: new` makes a private ntfy topic. Only when [email or push](#email-and-phone-push) is set up |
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
| `/admin web link account:… [member:@x]` · `unlink` · `linked` · `access` | 🔒 admin | Link an Open WebUI website account to a Discord member, or let Open WebUI accounts in without Discord ([details](#on-the-open-webui-website-too)) |
| `/admin auto status` · `on` · `off` · `run` · `approvals` | 🔒 admin | The [automations](#automations): what each does and its last run, switch one on or off, run one now, and bad files waiting for your OK to replace |
| `/admin alerts [test]` | 🔒 admin | Where admin alerts go (Discord, email, phone push), with a test |

🎟️ = admins and the Inviter role. 🔒 = admins. Everything else is open to every member.

**Members never see `/setup` or `/admin` in their slash menu**: Discord only shows them to people with the *Manage Server* permission. To show them to a role without it, go to Server Settings → Integrations → the bot, and allow that role on those commands. The bot still checks the admin role itself either way. `/help` only lists what the person asking can use, grouped in plain language.

Search results and replies are ephemeral, so only the person who asked sees them and channels don't flood. A command only appears when its service is configured.

---

## 1. Discord developer portal setup

1. Go to <https://discord.com/developers/applications> → **New Application**, and give it a name.
2. **Bot** tab → **Reset Token** → copy it into `DISCORD_TOKEN`.
   Leave the **Privileged Gateway Intents** (Presence, Server Members, Message Content) **off**. The bot uses slash commands. It connects with the `Guilds` and `GuildMessages` intents (so commands-only channels can remove messages, and the AI helper can answer @mentions), plus `DirectMessages` when the AI helper is on. The one exception: with the [AI helper](#ai-helper-open-webui), turn **Message Content Intent** on if you want members to chat in its private threads without @mentioning the bot each time. The bot checks this setting at startup and only asks for it when it's on.
3. **Installation** or **OAuth2 → URL Generator**: choose the scopes **`bot`** and **`applications.commands`**, and these bot permissions: *View Channels, Send Messages, Embed Links, Attach Files, Read Message History, Manage Roles* (for the ping roles), *Manage Messages* (for commands-only channels, and for moving @mentions into the AI helper's private threads), *Create Private Threads* and *Send Messages in Threads* (the AI helper). Or use this URL with your Application ID (from **General Information**):

   ```
   https://discord.com/oauth2/authorize?client_id=YOUR_APPLICATION_ID&scope=bot%20applications.commands&permissions=343865945088
   ```

   If the bot is already in your server, opening the new URL updates its permissions.

   Open it and add the bot to your server.
4. In Discord, go to **User Settings → Advanced → Developer Mode** and turn it on. Then right-click to copy IDs:
   - the server icon → **Copy Server ID** → `GUILD_ID`
   - each channel → **Copy Channel ID** → `STATUS_CHANNEL_ID`, `NOTIFY_CHANNEL_ID`, `ADMIN_CHANNEL_ID`
   - your admin role (Server Settings → Roles) → **Copy Role ID** → `ADMIN_ROLE_ID`, and the role allowed to hand out invites → `INVITER_ROLE_ID`
5. If those channels are private, give the bot's role access to them. It needs to send messages, embed links and read message history. The status channel also needs read history, because the bot edits its own board message there.
6. In **Server Settings → Roles**, drag the bot's role **above** the Movies / TV / Music / Server status roles (the bot creates them on `/setup welcome`), or it can't hand them out.

Commands are registered to your server only (`GUILD_ID`), so they show up straight away, with no hour-long global propagation.

## 2. Configure

Copy `.env.example` to `.env` and fill it in. Every variable has a comment. Leave a service's block empty and its commands and status line disappear, while everything else keeps working.

Where to find each key:

| Service | Where |
|---|---|
| Seerr | Settings → General → **API Key** |
| Plex | [Finding an authentication token](https://support.plex.tv/articles/204059436) |
| Tautulli | Settings → Web Interface → **API key** (enable the API) |
| Lidarr / Radarr / Sonarr | Settings → General → Security → **API Key** |
| Aurral | Settings → General → **API access** (the *admin* key) |
| Wizarr | Settings → **API Keys** → Create (it's shown once; copy it then). Interactive API docs are at `http://<wizarr>/api/docs/` |

## 3. Docker networking (the usual pitfall)

The bot calls every service from inside its container, so:

- **Never use `localhost` or `127.0.0.1`.** Inside the container that's the bot itself. The bot logs a warning if you do.
- **Use container names on a shared user-defined network**, e.g. `http://lidarr:8686`. Unraid's default `bridge` network does *not* resolve container names, so create one network and attach your containers to it:
  ```bash
  docker network create media
  # Unraid UI: edit each container → Network Type: "Custom: media"
  ```
- **Plex in host network mode?** Use the Unraid host's IP: `PLEX_URL=http://192.168.1.10:32400`.

Senders follow the same rule when they post webhooks to the bot. A container on the `media` network uses `http://mediahub-bot:8787/...`. Anything in host mode, such as Tautulli or Plex, uses `http://<unraid-ip>:8787/...`, which is why the compose file publishes port 8787.

## 4. Install on Unraid

Every push to `main` builds an image and publishes it as **`ghcr.io/nogref/mediahub-bot:latest`** (see *Publishing* below). Unraid just pulls it, with no building on the server.

**One-time: let Unraid pull the image.** The repository is private, so its package starts private too. Pick one:
- **Make the package public** (easiest; the image holds no secrets, since tokens live in Unraid's settings): GitHub → your profile → **Packages → mediahub-bot → Package settings → Change visibility → Public**.
- Or keep it private and log Unraid in once (terminal): `docker login ghcr.io -u Nogref`, with a GitHub token that has the `read:packages` scope as the password.

**Option A: Unraid template (recommended)**

1. Copy `unraid/my-mediahub-bot.xml` to the flash drive at `/boot/config/plugins/dockerMan/templates-user/my-mediahub-bot.xml` (e.g. via the `flash` share). **Keep that exact name, and make sure no other copy is in that folder** (see the box below).
2. **Docker** tab → **Add Container** → **Template** dropdown → **mediahub-bot**.
3. Fill in `DISCORD_TOKEN`, `GUILD_ID`, the channel IDs and the services you use (or leave the Discord ones empty to [run without Discord](#without-discord)). Leave the rest empty. Click **Show more settings** for tuning options, email, phone push and the automations.
4. **Network Type**: pick the same custom network as your other containers so URLs like `http://lidarr:8686` work (see section 3). On plain *bridge*, use `http://<unraid-ip>:<port>` URLs instead.
5. **Apply**. Updates arrive through Unraid's usual **Check for Updates**.

`PUID`/`PGID` default to 99/100 (nobody:users). The container fixes ownership of the appdata folder itself, so there's no manual `chown`.

> **Settings keep showing blank (or vanish after an update)?** Unraid saves your values in `templates-user/my-mediahub-bot.xml`. But when you open **Edit**, or when it applies an update, it loads the *first* file in that folder (alphabetically) whose name inside says `mediahub-bot`. An extra copy such as `mediahub-bot.xml` sorts first, so Unraid keeps loading that blank copy and rebuilds the container from it. Fix it once in the Unraid terminal:
> ```bash
> cd /boot/config/plugins/dockerMan/templates-user
> grep -l "<Name>mediahub-bot</Name>" *.xml   # should list ONLY my-mediahub-bot.xml
> rm mediahub-bot.xml                          # delete any other file it lists
> ```
> Then **Edit** the container, fill your values in once more and **Apply**. They'll stick from then on.

**Belt and braces: `bot.env`.** The bot also reads settings from `/mnt/user/appdata/mediahub-bot/bot.env` (same `NAME=value` lines as `.env.example`). Anything set in the container wins, and anything blank there is taken from the file. Keeping your settings in that file means the bot stays configured even if the template loses them, and you can edit it over the network share.

**Option B: Docker Compose** (Compose Manager plugin or the CLI)

```bash
cp .env.example .env && nano .env
docker compose up -d        # pulls ghcr.io/nogref/mediahub-bot:latest
docker logs -f mediahub-bot
```

A healthy start logs the configured services, the enabled modules, `logged in as …` and `registered N command(s)`. `GET http://<host>:8787/healthz` returns `{"ok":true,"discord":"connected"}`, and the container's Docker health check uses it too.

**After the first start**, do the rest from Discord (it's stored by the bot, so the Unraid template can stay short):

1. `/setup channels announcements:#new-stuff status:#server-status admin:#admin`
2. `/setup welcome channel:#start-here` posts the welcome post, which has a ping-settings button. Then edit it with `/setup edit post:welcome`.
3. Optional: `/setup links aurral:https://music.example.com plezy_relay:https://relay.example.com`, `/setup stats channel:#…`, `/setup plezy channel:#…`
4. `/setup show` lists everything that's set.

---

## 5. Webhooks: pointing your apps at the bot

Every sender posts JSON to:

```
http://mediahub-bot:8787/webhook/<service>?secret=<WEBHOOK_SECRET>
```

`<service>` is one of `seerr`, `tautulli`, `radarr`, `sonarr`, `lidarr` or `aurral`. Instead of `?secret=`, a sender can present the secret as an `X-Webhook-Secret: …` or `Authorization: Bearer …` header. Every setup below has a **Test** button. A test shows up as a small "webhook connected" notice in the admin channel.

**Public announcements are off by default.** With them off, webhooks still feed the admin notices and make request trackers update straight away, but nothing new is posted in the announcements channel. Turn them on with `/setup announcements mode:on`.

When they're on, events are batched: everything that arrives within `NOTIFY_BATCH_SECONDS` (60 s) becomes **one message per channel**. One item gets a full card with its poster. Several get a single summary ("🆕 7 new additions", grouped into Movies / TV / Music, with episode runs collapsed to `S02E01–E05`). The same title reported by several apps, say Radarr and then Seerr and then Tautulli, is announced once. **Playback events are never posted.**

### Seerr (recommended: the most reliable "it's on Plex" signal)

Settings → Notifications → **Webhook**

- **Enable Agent**: on
- **Webhook URL**: `http://mediahub-bot:8787/webhook/seerr?secret=…`
- **JSON Payload**: leave the default
- **Notification Types**: **Media Available**, **Issue Created** (posted to the admin channel) and **Issue Resolved** (DMs whoever reported it with `/report`). Optionally **Media Failed** (admin channel)

### Tautulli (recently added + Plex up/down)

Settings → Notification Agents → **Add a new notification agent → Webhook**

- **Configuration** tab: Webhook URL `http://<unraid-ip>:8787/webhook/tautulli?secret=…`, Webhook Method **POST**
- **Triggers** tab: **Recently Added**, and optionally *Plex Server Down / Back Up*, *Plex Remote Access Down / Back Up* and *Plex Update Available*. Leave the playback triggers off; the bot ignores them anyway.
- **Data** tab: for **each** trigger you enabled, paste this into its **JSON Data** box:

```json
{
  "action": "{action}",
  "media_type": "{media_type}",
  "title": "{title}",
  "show_name": "{show_name}",
  "episode_name": "{episode_name}",
  "season_num": "{season_num}",
  "episode_num": "{episode_num}",
  "artist_name": "{artist_name}",
  "album_name": "{album_name}",
  "year": "{year}",
  "summary": "{summary}",
  "poster_url": "{poster_url}",
  "tmdb_id": "{themoviedb_id}",
  "tvdb_id": "{thetvdb_id}"
}
```

Posters only come through if Tautulli has an image host set (Settings → 3rd Party APIs → **Image Hosting**). Otherwise announcements just have no picture. To test, send `{"action": "test"}` from the agent's **Test Notifications** tab.

### Radarr and Sonarr (optional)

Settings → Connect → **+ → Webhook**: URL `http://mediahub-bot:8787/webhook/radarr?secret=…` (or `/sonarr`), Method **POST**. Turn on:

- **On File Import** (older versions call it *On Import* / *On Download*). Upgrades are skipped.
- **On Health Issue**, **On Health Restored** and **On Manual Interaction Required** go to the admin channel.

Imports make the requester's tracker check straight away (and are announced, if announcements are on). If you already use the Seerr or Tautulli webhooks you can skip these, unless you want faster tracker updates or the health alerts.

### Bazarr (optional): `/subtitles`

`BAZARR_URL` and `BAZARR_API_KEY` (Bazarr → Settings → General → Security), plus `BAZARR_LANGUAGE` for the language to get when nobody says which (default `en`). Bazarr has to use the same Radarr and Sonarr as the bot. Subtitles from the subtitle sites go through Bazarr's own providers and blacklist, so "wrong or bad" never brings the same file back. Members can ask for the same fix on the same title once every 2 minutes (the sites limit how often they can be asked); admins any time.

### Lidarr

Settings → Connect → **+ → Webhook**: URL `http://mediahub-bot:8787/webhook/lidarr?secret=…`, Method **POST**. Turn on:

- **On Release Import**. This updates the requester's tracker straight away (and announces the album, if announcements are on), because Aurral and Navidrome index the same music folder.
- Optionally **On Health Issue**, **On Health Restored**, **On Download Failure** and **On Import Failure**, which go to the admin channel.

### Aurral

Settings → Notifications → Webhooks → **Add**

- **URL**: `http://mediahub-bot:8787/webhook/aurral?secret=…`
- **Body** (a body makes Aurral send a POST):
  ```json
  {"event":"$event","artist":"$artistName","album":"$albumName","title":"$title","message":"$message"}
  ```
- **Events**: **Request available**. The bot ignores the others (track added, flows, discovery, artist added), so leave them off.
- Use **Send test** to check it.

### Wizarr

Wizarr doesn't post to the bot. The bot calls Wizarr's REST API with `WIZARR_URL` and `WIZARR_API_KEY`, which you create under Wizarr → Settings → **API Keys**. Set `WIZARR_PUBLIC_URL` to the address your friends open, so invite links work outside your network.

---

## Request trackers: how members hear about their requests

Nothing about a request is posted publicly. Whoever asked gets a **live tracker card in their DMs** that updates itself, with a **Refresh** button:

- **Movies and albums:** requested → finding a copy → downloading (progress bar and time left) → on Plex / in the music library.
- **TV shows:** one line per requested season, e.g. *Season 1: 8 of 10 on Plex ▰▰▰▰▰▰▰▰▱▱ · Season 2: ⬇️ 3 downloading*, plus seasons that haven't started yet with their date. It's done when every episode that has aired is on Plex; episodes still to air show up as they come out.
- **Not out yet** (a movie that isn't out to watch at home, a season that hasn't started): the card shows the expected date and the bot checks every few hours.
- **Waiting for approval** (requests made on the Seerr website when Seerr needs approval): the card says so. Declined requests end with a DM.
- When it's ready, the card turns green and they get a **short new DM** so their phone buzzes. The cards never mention Radarr, Sonarr, Seerr, Lidarr or Aurral.
- **Stalled:** if nothing has happened for 24 hours after it's out (no copy found, or a download stuck), the member gets a DM saying the admins know, and the admin log (`/setup channels redownload_log:#…`, or the admin channel) gets a note with what's missing and which app to check. The bot keeps watching. With the [AI helper](#ai-helper-open-webui) on, the AI gets one go at fixing it first. If it works, only the member hears ("it was stuck, so I took a look: …"). If it doesn't, or it's still stuck a day later, the admins get the usual note plus what the AI found.
- After `REQUEST_TRACK_DAYS` (30) it stops watching and tells both sides. For things that weren't out yet, the 30 days start on release day.
- **DMs closed:** the reply where they made the request keeps updating for 15 minutes, and `/requests` shows the same cards anytime. If announcements are on, the "it's ready" message falls back to an @ in the announcements channel.

Where trackers come from:

- **`/request`** in Discord, including titles someone else already asked for.
- **The Seerr website or app:** every `REQUEST_RECONCILE_MINUTES` (10) the bot looks for new Seerr requests and sends a tracker to whoever made them, as long as they've added their Discord user ID in Seerr → Profile → Settings → Notifications. On the first check it also picks up their requests from the last 30 days that haven't arrived yet. `0` turns this off.
- **The AI helper:** when it makes a Seerr request for someone, they get the same tracker.
- **Requests from before this update** that hadn't arrived yet get a tracker once, shortly after the bot starts.

With `RADARR_*` and `SONARR_*` set, trackers show exact per-episode counts and download progress. Without them, they fall back to Seerr's view (per-season status and Seerr's download progress). Webhooks (Seerr, Tautulli, Radarr, Sonarr, Lidarr, Aurral) make a tracker check straight away instead of on its next pass.

## AI helper (Open WebUI)

For members who don't know (or don't want) the commands: they ask in plain words and your Open WebUI model answers, using its MCP tools for Seerr, Radarr, Sonarr and Plex. Every command keeps working exactly as before.

**Where members talk to it**

- **`/ask question:…`**: a private answer only they see. Another `/ask` within 30 minutes carries on the same conversation.
- **DM the bot.**
- **@mention it in a channel.** The bot moves the question into a **private thread** that only that member and the admins can see (it deletes the original message and quotes it in the thread), and answers there. Follow-ups in the thread continue the conversation.
- Commands that come up empty (`/request` finds nothing, `/redownload`, `/missing` or `/report` can't find the title) offer an **Ask the helper** button. The welcome post, `/help` and the commands-only "your message was removed" DM all mention it.

A conversation is forgotten after `AI_IDLE_MINUTES` (30) of quiet, and its thread is archived (the member and admins can still find it). Members are limited to `AI_HOURLY_LIMIT` (30) messages an hour; admins aren't.

**It works through the bot's own commands.** With `AI_BOT_TOOLS_URL` set, the model's tools include every command the member can use (`/request`, `/requests`, `/redownload`, `/missing`, `/report`, `/status`…). When it uses one, the member sees exactly what the command shows, in the same conversation: ask for a show and the `/request` results card appears, the AI presses the right result for them (or lets them pick), and the card turns into the live tracker. In a DM, that card is the tracker. Permissions and limits are the same as typing the command: members can't run admin commands through the AI, and it can only press buttons the member was shown. `/setup`, `/suggest` (a form) and `/ask` aren't offered.

**Plex, Radarr and Sonarr, built in.** The same connection gives the model the bot's own tools for checking the library and looking after downloads, so you don't need separate arr or Plex MCP servers for this. They're built for an agent to find its way:

| Tool | Who | What |
|---|---|---|
| `find_title` | everyone | Finds titles by name; each gets a **ref** like `movie/438631` or `show/1399` that every other tool takes, and a status: **✅ on Plex** (checked against Plex's own library), requested, or not requested. Titles on Plex that the search didn't list are added too |
| `library_search` | everyone | Searches what's on Plex right now, forgivingly (see below), with library, quality, seasons/episodes and when it was added |
| `recently_added` | everyone | The newest movies and shows on Plex |
| `what_to_watch` | everyone | "What should I watch?": picks from Plex by mood ("something funny", "scary", "for the kids"), genre, length, movie or show, or "like Interstellar", best rated first with some variety. Cards have posters, Watch links and **Something else** |
| `playback_check` | everyone | "Why is it buffering?": looks at their stream while it plays (from Tautulli, or Plex itself) and explains it: converted or not and why (the app's quality setting, a device that can't play HEVC, HDR, subtitles drawn into the picture), Plex Relay, whether the server keeps up, and what to try, plus what needs an admin. Members only ever see their own stream (found by their linked Plex account, website email or name, or the title they're watching); admins can see everyone's |
| `title_status` | everyone | Everything about one title: on Plex (season by season for shows), who requested it, Radarr/Sonarr state (monitored, release dates, files, per-season counts), the download queue with stuck downloads flagged, recent history, a **diagnosis** in plain words, and **Next:** lines with the exact calls to make |
| `downloads` · `upcoming` · `recent_activity` | everyone | The queue (progress, stuck ones), what's airing or coming out, and recent grabs/imports/failures |
| `search_again` | everyone | Search now for a movie, a show's missing episodes, a season or one episode (members: once per title every 15 minutes) |
| `retry_download` | everyone | For a stuck or failed download: remove it, block that release, search for another. Members can only retry downloads that are actually stuck |
| `list_releases` · `grab_release` | 🔒 admins | Every copy the indexers have (best first, with why each would be skipped), then grab one by its short id |
| `remove_download` · `set_monitored` | 🔒 admins | Remove a download (optionally block and search again); turn monitoring on or off for a movie, show or season |

None of them can delete files. The automatic stall fixer uses them too, with the admin set, so it can pick a specific release when searching again isn't enough.

**"Do we have it?" comes from Plex itself**, not from Seerr's status (which can lag or be wrong). With `PLEX_URL` set, the bot keeps an index of every movie and show library, with the TMDB/TVDB/IMDb IDs Plex stores (older Plex agents included), re-read in the background every 10 minutes. A title in two libraries (say Movies and 4K Movies) shows once with both. Title matching forgives what people type: accents, punctuation, a missing "The", `&`/and, "Part 2"/"Part Two"/"Part II", words run together ("spiderverse"), small typos, and a year or "season 2" in the question. Numbers have to agree, so "Toy Story 3" is never a match for "Toy Story 4". Before it ever answers "not on Plex", the bot re-reads the library if it's more than a minute old and asks Plex's own search too (which knows alternate titles). The model is told not to say "we don't have it" until a second, looser search also comes up empty, and to name a close match (another year, a sequel, the US version) rather than say no.

**What it does.** Requests go through the bot (or Seerr), and the member gets the usual [DM tracker](#request-trackers-how-members-hear-about-their-requests). For "why isn't it here yet?", it looks in Seerr and then Radarr/Sonarr (queue, history, search) and fixes what it can. When a tracker is stuck for a day, the AI gets one go at fixing it before the admins hear about it (`AI_STALL_FIXES`). It doesn't use app names with members, and it knows the bot's commands so it can point to them. Admins get a version that can name the apps and do admin jobs.

**Asking first.** The model is told to ask before anything big (replacing or deleting files, re-downloading something that's on Plex), and its yes/no questions get **Yes / No** buttons. For a guarantee that doesn't depend on the model, turn on Open WebUI's **Tool Permissions** (below): Open WebUI then pauses risky tool calls, and the bot shows **Go ahead / Don't** buttons. Only the person who asked, or an admin, can press them. Sending a new message instead counts as *Don't*.

**When it's down.** If Open WebUI can't be reached or takes longer than `AI_TIMEOUT_SECONDS` (300), members get a short note plus the command that most likely does what they asked. It's also on the status board as "AI helper".

### Setting it up

1. **Open WebUI 0.13 or newer.** In Admin Settings, allow API keys, then create one under Settings → Account → API Keys. The AI works as that account, and each conversation is saved there as a chat titled `Discord · <name> · …`, so admins can read them in Open WebUI.
2. **The model.** Point `OPENWEBUI_MODEL` at the model to use. A model you made in Workspace → Models keeps its own system prompt (the bot's instructions are added after it) and **the tools attached to it**: Open WebUI drops a model's attached tools for API calls, so the bot reads them and passes them along. The startup log lists them.
   **Safer tools for members (optional):** in Admin Settings → Integrations, add an MCP server a **second time** with a new ID (e.g. `radarr-safe`) and a **Function Name Filter List** holding only what members should have: looking things up, searching, requesting, and retrying downloads. Put those IDs in `AI_MEMBER_TOOL_IDS`; admins keep the model's full set.
3. **Ask-first switch (recommended).** In Admin Settings, turn on **Tool Permissions** and its **Auto** mode. Open WebUI then pauses calls that look destructive or hard to undo, and the bot asks the person to confirm.
4. **Bot settings:**

   | Variable | What |
   |---|---|
   | `OPENWEBUI_URL` | Open WebUI's address as the bot reaches it, e.g. `http://open-webui:8080` |
   | `OPENWEBUI_API_KEY` | The API key from step 1 |
   | `OPENWEBUI_MODEL` | The model's ID (Workspace → Models), e.g. `plex-assistant` |
   | `AI_MEMBER_TOOL_IDS` | Optional: tool IDs for members instead of the model's own, e.g. safe copies `radarr-safe,sonarr-safe,seerr-safe` |
   | `AI_ADMIN_TOOL_IDS` | Optional: tool IDs for admins (default: the model's own, else the members') |
   | `AI_FIX_TOOL_IDS` | Optional: tools for automatic stuck-request fixes (default: the members') |
   | `AI_STALL_FIXES` · `AI_IDLE_MINUTES` · `AI_HOURLY_LIMIT` · `AI_MAX_PARALLEL` · `AI_TIMEOUT_SECONDS` | See `.env.example` |
   | `AI_INSTRUCTIONS` | Optional house rules added to the bot's instructions |
   | `AI_BOT_TOOLS_URL` | Where Open WebUI reaches the bot, e.g. `http://mediahub-bot:8787`: turns on the bot's own commands as tools (step 5) |
   | `AI_BOT_TOOLS_KEY` | Optional key for those calls (one is made up if empty) |

5. **The bot's own commands (recommended):** set `AI_BOT_TOOLS_URL` to the address Open WebUI reaches the bot at, e.g. `http://mediahub-bot:8787` (the `WEBHOOK_PORT`; both containers on the same Docker network). On startup the bot adds itself in Open WebUI as **mediahub-bot** (Admin Settings → Integrations), with a key and `X-Chat-Id: {{CHAT_ID}}` and `X-OpenWebUI-User-Id: {{USER_ID}}` headers so it knows which conversation (or which website user) each call is for, open to every account (the bot decides what each person may do; access you set by hand there is kept), and checks Open WebUI can reach it: the log says `ai: the bot's commands are added in Open WebUI…`. That needs the API key to be an admin's; otherwise the log says how to add it by hand. With this on, the bot's own Plex/Radarr/Sonarr tools (above) replace separate arr and Plex MCP servers: you can remove them from the model, and from `AI_MEMBER_TOOL_IDS`/`AI_ADMIN_TOOL_IDS`.
6. **Discord:** re-open the invite link from [section 1](#1-discord-developer-portal-setup) so the bot gets *Create Private Threads* and *Send Messages in Threads*. Optionally turn on **Message Content Intent** (Developer Portal → Bot) so members don't have to @mention the bot in its threads. Admins see private threads if their role has Administrator or *Manage Threads*.

On startup the log says `ai: connected to Open WebUI 0.13.x, model …` and lists the tool IDs, or explains what's wrong (wrong model ID, unreachable, no member tools). With Plex set up it also says `ai: indexed Plex for the helper: 1204 movies and 312 shows in …`.

### On the Open WebUI website too

The same tools work when you and your friends chat with the model on the Open WebUI site itself, not just in Discord:

1. Turn on the bot's own commands (step 5 above).
2. In **Workspace → Models**, edit your model (e.g. `plex-assistant`): tick **mediahub-bot** under Tools, and untick the old arr and Plex MCP servers.
3. **Share the model with your friends** (its visibility in Workspace → Models). Open WebUI 0.13 also checks the **base model** it's built on: in Admin Settings → Models, open that base model and share it too, or friends get "Model not found".
4. Make their Open WebUI accounts, then link each one to their Discord account in Discord: `/admin web link account:<their name or email> member:@them` (the account box suggests the website's accounts as you type). Leave out `member` to link your own. `/admin web linked` lists links; `/admin web unlink` removes one.

A **linked** account gets exactly what that member has in Discord: the same commands (`request_movie`, `missing`, `redownload_start`…), admin tools only for admins, and the same limits. Commands run as them, so a request on the website is their request. An account that **isn't linked** can only look things up (`find_title`, `library_search`, `recently_added`, `title_status`, `downloads`, `upcoming`, `recent_activity`), and the model is told to say an admin needs to link it.

**Friends without Discord.** Run `/admin web access` once to let Open WebUI accounts work on their own, no Discord account needed:

- `who: Every Open WebUI account you've let in`: anyone with an account in Open WebUI. New sign-ups wait as *pending* until you approve them in Open WebUI (Admin → Users), and pending accounts get nothing, so this is safe as long as you make or approve the accounts yourself.
- `who: Only one Open WebUI group` with `group: <name>`: just the people you put in that group (Open WebUI → Admin → Users → Groups).
- `who: Only accounts linked to Discord`: the default.

Those accounts get member powers: requests with live tracker cards, `/missing`, `/redownload`, `/report`, their own `/requests`, and the look-up cards. Open WebUI admins get admin powers. Discord-only commands (`/pings`, `/plex`) aren't offered to them. In admin logs and alerts they're named, e.g. **Alice** (website), instead of @mentioned, and nothing tries to DM them: the card in the chat is where they follow things. `/admin web linked` shows who's in. An account linked to a Discord member always acts as that member instead.

**Link your own account too.** Your Open WebUI account (the admin one) is an account like any other: until it's linked (`/admin web link account:<you>`, leaving out `member`) or let in with `/admin web access`, it only gets look-ups. The bot's log says so whenever an unlinked account chats: `ai: website account … isn't linked to a Discord member…`, with the command to run.

**Look-ups are cards too.** "Do we have…?", "what's downloading?", "what's new?", "what's coming out?" and the details of one title come back as cards: posters (from Plex itself for what's on Plex), ✅ On Plex with library, quality and when it was added, **Watch** links straight into Plex, **Request** buttons for what isn't there yet (the card then turns into the live tracker), **Details** for the full story of a title, and **Search again** / **Retry the download** when something's stuck. The downloads card, and a title's card while it downloads, stay live with progress bars. Accounts that aren't linked get these cards too, but tapping their buttons needs a linked account.

**Cards and live trackers in the chat.** On the website, whatever a command would post in Discord shows up in the chat as a card: the same embeds, posters, fields and buttons, drawn to match Open WebUI (light or dark). It's an [MCP App](https://modelcontextprotocol.io/extensions/apps), which Open WebUI 0.13 shows by itself; there's nothing to install.

- **Buttons work.** Tap a search result on a `/request` card and it's requested, just like in Discord. Menus, links and Refresh work too. A tap goes straight to the bot as the person looking at the card (only the card's owner and admins can see or press it). Buttons that open a form say to use Discord.
- **The request card becomes the live tracker.** No tracker card in Discord: the card in the chat goes from searching to downloading (with a progress bar and time left) to ✅ on Plex, checking every few seconds while something downloads and stopping once it's done. They still get the usual one-line Discord DM when it's ready, so their phone buzzes.
- **Reopening a chat** shows each card as it is now, not as it was.
- The model can press buttons too (`press_button`) when someone has already said which one, and the card updates in place. Cards are saved (`/data/bot.db`), so they keep working after a restart, and are cleared after 45 days.

If cards say *Invalid app binding*, Open WebUI's secret key changed (it keeps one in its data folder, or `WEBUI_SECRET_KEY`); ask again to get fresh cards.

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

## Automations

The bot fixes what's safe to fix on its own, then tells you what it did ("fix, then tell me"). Anything that would delete a file in your library waits for your OK. Each one is on by default (the `AUTO_*` settings), can be switched with `/admin auto on|off`, and `/admin auto run` runs one now and shows what it did (or what it's keeping an eye on). Reports go to the Discord log channel (`/setup channels redownload_log:#…`, or the admin channel) and by [email and push](#email-and-phone-push).

**Queue doctor** (every 10 minutes): looks over *everything* in Radarr's and Sonarr's download queues, not just members' requests.
- **Failed downloads**, and ones that can't be used (a sample, no video files, an `.exe`, password-protected): removed from the download client, that release blocklisted, and a new search started. It waits 15 minutes first, since Radarr/Sonarr often handle failures themselves.
- **Stalled downloads** (no seeds, no connections, or no progress for `AUTO_STALL_HOURS`, 6): the same.
- **Waiting for a manual import** because the release was matched by ID: imported, but only the files Radarr/Sonarr have nothing against.
- **Not an upgrade** for the copy you already have: the download is removed (the library copy stays) and the release blocklisted.
- **Anything else**: the [AI helper](#ai-helper-open-webui) gets one go first (`AUTO_AI_FALLBACK`), otherwise you get one note saying it needs a look.
- After `AUTO_MAX_TRIES` (3) fixes of the same title in a week it stops and asks you instead, so a title that keeps failing can't loop forever. It never touches files in the library, and it coordinates with the request trackers' own stall fixer so they don't both act on one title.

**Bad-file check** (after each import: Radarr/Sonarr webhooks trigger it, and it sweeps the import history every 30 minutes): flags copies that are clearly wrong:
- a camera copy (CAM, telesync, telecine) recorded in a cinema;
- much shorter than the movie (under 75%) or episode (under 50%) should be: cut off, or a sample;
- no audio in the title's original language or one of `AUTO_GOOD_LANGUAGES` (English by default), e.g. a dub-only copy;
- empty or unreadable (a few MB, or no video track).

Each one is posted with **Replace it** / **Keep it** buttons (Discord, `/admin auto approvals` on the website, and in the email/push when `BOT_PUBLIC_URL` is set). **Replace it** blocklists that release, deletes the file (into your recycling bin, if the app has one) and searches for a better copy. Links in emails only show a confirm page; nothing happens until you press the button on it. They're signed, work once and expire after 7 days.

**Missing search** (every `AUTO_MISSING_HOURS`, 6): monitored episodes that aired over a day ago and monitored, released movies with no file get searched, at most `AUTO_MISSING_PER_RUN` (25) a run, each title backing off 1, 2, 4, then 7 days between searches so your indexers aren't hammered. The next report says which turned up.

**Health watch** (every 5 minutes): Radarr/Sonarr/Lidarr's own health warnings (indexers failing, download client unreachable, root folder missing…), free disk space (under `AUTO_DISK_MIN_GB`, 50, or 5%), and Plex remote access dropping (once it has worked). A failing indexer or download client is re-tested first, which often clears it; a problem is only reported if it's still there on the next check, and you hear again when it's fixed. Services going up and down are the [status board](#status-board)'s job, which now also alerts by email and push.

## Email and phone push

Set up email (`SMTP_*`) and/or phone push ([ntfy](https://ntfy.sh): `NTFY_*`) and the bot uses them for two things.

**Admin alerts:** everything that goes to the admin channel (health issues, failed downloads, stuck requests, automation reports, services down) also goes to `ADMIN_EMAIL` and the `NTFY_TOPIC` phone topic. Email collects them into one message every `ALERT_DIGEST_MINUTES` (5); push gets `ALERT_PUSH_LEVEL` (warnings and up) at once. Bad files waiting for your OK go out straight away on both, with **Replace it** / **Keep it** buttons when `BOT_PUBLIC_URL` is set (the address your phone can reach the bot at; on a phone, ntfy's buttons work without opening anything). `/admin alerts test:True` checks the setup.

**Everyone's own updates:** with `/notify` each person chooses Discord DMs (the default), email, phone push, or everywhere. `push_topic: new` makes them a private ntfy topic and says how to subscribe in the ntfy app. People who use the website without Discord get email by default, to the address on their Open WebUI account. Discord members whose DMs are closed fall back to email or push if they've set one up. Logins (like Aurral passwords) only ever go by Discord DM.

To get started: install the ntfy app on your phone, subscribe to a long random topic (e.g. `mediahub-admin-k3j9x2`), and set `NTFY_TOPIC` to it. For email, any SMTP account works; with Gmail, use an [app password](https://support.google.com/accounts/answer/185833) and `smtp.gmail.com`, port 587.

## Without Discord

Leave `DISCORD_TOKEN` empty and the bot runs for everything else: the request trackers (on the [website](#on-the-open-webui-website-too) cards, and by email/push), the automations, webhooks, the status checks, the Open WebUI tools and the AI helper on the website. Website accounts can act on their own straight away (the default for `/admin web access` becomes *everyone* Open WebUI has let in; Open WebUI admins are the bot's admins), and the bot's commands still run for them as cards, including `/admin auto`, `/notify` and the rest. `/healthz` shows `"discord": "off"`.

The same goes when Discord *is* set up but isn't there: if the token is wrong the bot logs it and carries on, and if Discord is down at start-up the trackers and automations start anyway after two minutes. Discord comes back with a restart (or by itself, once it connects).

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

---

## Adding a new handler

Each feature is one file in `src/modules/` that exports a **factory**. The factory gets the shared context (config, service clients, SQLite store, Discord client, notifier, ping roles, access checks, and an in-process event bus) and returns a `BotModule`, or `null` when what it needs isn't configured. Then the feature simply doesn't exist: no commands are registered and it never runs. `src/modules/index.ts` is the list of features. Delete a line, and its file, to remove one.

A module can contribute any of:

| Field | Purpose |
|---|---|
| `commands` | Top-level slash commands (`/stats`) |
| `subcommands` | Subcommands; several modules can share a parent (`/request movie` comes from one module, `/request album` from another) |
| `components` | Button/select handlers, keyed by the `custom_id` prefix before the first `:` |
| `routes(router)` | Express routes on the webhook server |
| `start()` / `stop()` | Timers and background work, called when Discord is ready and at shutdown |

`gate: "admin" | "inviter" | "music"` on a command restricts who can run it (checked once, centrally, before your handler runs). `/help` hides gated commands from people who can't use them. Every handler runs inside a try/catch, so a thrown error, including an `ApiError` from a timeout or a service that's down, becomes a friendly ephemeral reply instead of a crash.

### Example: `/upcoming` from Sonarr's calendar

**1. Give the service client the API call** (`src/services/simple.ts`, in `ArrClient`):

```ts
calendar(days = 7): Promise<Array<{ title: string; seasonNumber: number; episodeNumber: number; airDateUtc: string; series?: { title: string } }>> {
  const start = new Date().toISOString();
  const end = new Date(Date.now() + days * 86_400_000).toISOString();
  return request(this.name, `${this.cfg.url}/api/v3/calendar`, {
    query: { start, end, includeSeries: true },
    headers: { "X-Api-Key": this.cfg.apiKey ?? "" },
  });
}
```

**2. Write the module** (`src/modules/upcoming.ts`):

```ts
import { EmbedBuilder, MessageFlags } from "discord.js";
import { Colors, ts } from "../core/discord.js";
import type { ModuleFactory } from "../core/module.js";

export const upcoming: ModuleFactory = ({ services, cfg }) => {
  const sonarr = services.sonarr;
  if (!sonarr || !cfg.sonarr?.apiKey) return null; // feature off unless configured

  return {
    name: "upcoming",
    commands: [
      {
        name: "upcoming",
        description: "Episodes airing in the next 7 days",
        execute: async (i) => {
          await i.deferReply({ flags: MessageFlags.Ephemeral });
          const eps = await sonarr.calendar(7);
          const lines = eps.map((e) => `${ts(Date.parse(e.airDateUtc), "f")} · **${e.series?.title ?? e.title}** S${e.seasonNumber}E${e.episodeNumber}`);
          await i.editReply({ embeds: [new EmbedBuilder().setColor(Colors.info).setTitle("📅 Coming up").setDescription(lines.join("\n") || "Nothing this week.")] });
        },
      },
    ],
  };
};
```

**3. Register it** in `src/modules/index.ts`:

```ts
import { upcoming } from "./upcoming.js";
export const moduleFactories: ModuleFactory[] = [ /* … */, upcoming ];
```

Restart the bot. Commands are re-registered on every start, and `/help` lists it automatically.

### Adding a webhook source

Write a parser in `src/webhooks/<name>.ts` that turns the payload into `InboundEvent[]`, either `media` events (announcements, with `confirms: true` if the event proves the item is watchable) or `alert` events (admin notices). Then add it to `webhookParsers` in `src/webhooks/index.ts`. It's served at `/webhook/<name>` straight away, with batching, dedupe and request-tracker nudges handled for you.

---

## Publishing (GitHub Actions)

`.github/workflows/docker.yml` runs on every push and pull request:

1. **test**: `npm ci`, the full test suite, and a check that `unraid/mediahub-bot.xml` still matches `.env.example`.
2. **image** (on `main` and `v*` tags only): builds the image, **smoke-tests it** (native modules load, the container drops to uid 99, and it refuses to start without config), then pushes to `ghcr.io/<owner>/mediahub-bot` with tags `latest`, the short commit SHA, and the version for `v1.2.3`-style tags.

Change `.env.example` → run `node scripts/gen-unraid-template.mjs` → commit both. The template is deliberately named `my-mediahub-bot.xml`, the same file Unraid saves your values into, so copying it in can never leave a second, blank copy behind. Unraid doesn't add new template variables to an existing container, which is one reason most new settings live in Discord (`/setup`) instead. Dependabot opens weekly PRs for npm updates, grouping discord.js packages so they stay in step.

## Development

```bash
npm install
npm test          # builds, then runs unit tests and end-to-end flows against a mock Seerr/Lidarr/Aurral/Wizarr/Plex
npm run build && node --env-file=.env dist/index.js
```

Set `LOG_LEVEL=debug` to see each webhook and API call. Logs mask `apikey`/`token` query parameters.

### Layout

```
src/
  index.ts              boot: config → store → outbox → clients → modules → webhook server
                        (+ Discord when DISCORD_TOKEN is set; everything else starts without it)
  config.ts             env parsing; unconfigured services become undefined
  core/                 http (timeouts, ApiError), db (SQLite), registry (commands/routing),
                        access gates, ping roles, Discord-side settings, live messages
  services/             one thin API client per service
  modules/              one file per feature (see table above)
  ai/                   AI helper: conversations and turns, instructions, Discord formatting,
                        the bot's commands as MCP tools (botTools.ts, virtual.ts)
  redownload/           /redownload: app adapters, release picking, limits, the job state machine
  notify/               event types, batching notifier, embed rendering, outbox (email + ntfy)
  auto/                 automations: runner, queue doctor, bad-file check, missing search,
                        health watch, approvals (signed links)
  webhooks/             one payload parser per sender
  web/server.ts         Express: /webhook/:service, /healthz
test/                   node:test suites + mock upstream server
scripts/                Unraid template generator
unraid/                 Unraid template + icon
.github/                CI (test → build → smoke-test → push to GHCR), Dependabot
docker-entrypoint.sh    fixes /data ownership for PUID:PGID, then drops root
```

## Troubleshooting

| Symptom | Fix |
|---|---|
| No slash commands | Open `http://<unraid-ip>:8787/healthz`: `commands.ok` says whether registration worked, and `commands.hint` says how to fix it. The container log also prints a ready-made re-invite link. Usual causes: the bot was invited without `applications.commands` (re-invite with that link), or `GUILD_ID` isn't your server's ID. On mobile, fully close and reopen Discord once after the first registration |
| "I couldn't reach Lidarr" | Container networking: use the container name on a shared network, or the host IP. Never use localhost |
| "rejected the bot's API key" | Wrong key, or for Wizarr the key was deleted. Create a new one |
| Status board not updating | The bot needs Send Messages, Embed Links and Read Message History in that channel |
| Webhook test returns 401 | `?secret=` doesn't match `WEBHOOK_SECRET` |
| `DATA_DIR … isn't writable` | Normally handled by the container on start. If you run it with `--user`, `chown -R 99:100 /mnt/user/appdata/mediahub-bot` |
| Requests show as pending in Seerr | Shouldn't happen, because the admin API key auto-approves. If it does, check that the Seerr API key belongs to an admin |
| Unraid settings show blank / reset after an update | A second template copy is shadowing yours. See the box in section 4 |
| Ping buttons say "not allowed to change that role" | Move the bot's role above the ping roles in Server Settings → Roles |
| `/redownload` says redownloads "aren't fully set up" | The app has no Recycling Bin. Set it (see Self-serve redownloads); `/admin redownloads overview` shows which app |
| `/plex` says the account isn't on the share list | They signed in with a different Plex account than the one you shared with, or the invite isn't accepted yet. Once fixed, they run `/plex` again. This only blocks redownloads when `/admin redownloads plexcheck` is on |
| A redownload says 🆘 needs admin | Follow the log entry: finish the import in the app's Activity → Queue → Manual Import (or restore the old file from the recycling bin), then press **Mark resolved** |
| Unraid can't pull the image | Make the GHCR package public, or `docker login ghcr.io` (see section 4) |
| No emails | Check the log for `outbox:` lines. `/admin alerts test:True` sends a test. Port 465 needs `SMTP_SECURE=true`; 587 uses STARTTLS. Gmail needs an app password |
| Approve buttons in emails/pushes don't work | `BOT_PUBLIC_URL` must be the bot's address as your *phone* reaches it (e.g. a reverse-proxy URL or the Unraid IP and port on your home Wi-Fi). Links expire after 7 days; `/admin auto approvals` always works |
| The queue doctor removed something it shouldn't have | `/admin auto off which:Queue doctor`, and tell me what the queue item said. It only acts on failed, stalled (`AUTO_STALL_HOURS`) and import-blocked downloads, never on paused or queued ones |
| The AI helper says it's offline | Check the log line starting `ai:`. Usual causes: `OPENWEBUI_URL` uses localhost (use the container name or host IP), the API key is wrong or API keys aren't allowed, or `OPENWEBUI_MODEL` isn't one of the IDs it lists |
| The AI only chats, never looks anything up | The startup log says which tools members and admins get. Attach tools to the model in Workspace → Models (or set `AI_MEMBER_TOOL_IDS` to IDs from Admin Settings → Integrations). The model also needs native function calling (Open WebUI's default) |
| @mentions get answered by DM instead of a thread | The bot can't make private threads in that channel: give it *Create Private Threads* and *Send Messages in Threads* (or re-open the invite link) |
| The AI doesn't post the bot's cards, it just talks | Check the startup log for `ai: the bot's commands are…`. If Open WebUI couldn't reach the bot, `AI_BOT_TOOLS_URL` is wrong: it must be the address *Open WebUI's container* uses (container name on a shared network, or the Unraid IP and port), not localhost |
| Members have to @mention the bot in its threads | Turn on Message Content Intent in the Developer Portal → Bot, then restart the bot |

## Not used

`PROMOTE_SECRET` is in `.env.example` because it was in the original spec, along with "promotion buttons". No promotion feature was specified, so nothing reads it yet. Self-serve invites now use `INVITER_ROLE_ID` instead.
