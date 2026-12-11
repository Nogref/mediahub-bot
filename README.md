# MediaHub bot

A self-hosted helper for a Plex media server and the apps around it (Seerr, Radarr, Sonarr, Tautulli, Bazarr, Lidarr / Aurral, Wizarr). Your friends ask for movies and shows, see how each request is going, and get told when it's ready. Behind the scenes it fixes what it safely can on its own and tells you what it did.

People can use it from **Discord**, from your **Open WebUI** website (an AI assistant with cards and buttons), and get their updates by **email or phone push**. Discord is optional.

## What it does

- **Requests with live trackers.** `/request` (or "can you add Dune?") asks Seerr, and a tracker card follows it from finding a copy, through downloading (with a progress bar), to "it's on Plex". Whole film series at once, "notify me" for things someone else already asked for, and requests made on the Seerr site get trackers too. [Features](docs/features.md)
- **Fix it yourself.** Members replace a broken file (`/redownload`), fill in missing episodes (`/missing`), fix subtitles (`/subtitles`, via Bazarr) or report a problem (`/report`), with limits and approvals you control.
- **An AI helper.** Through your own Open WebUI model, people ask in plain words: "do we have Interstellar?", "why is it buffering?", "what should I watch tonight?". It runs the bot's commands for them and knows what's really on Plex. [AI helper](docs/ai-helper.md)
- **A website, no Discord needed.** On the Open WebUI site, the same commands show up as cards with posters and working buttons, and request cards turn into live trackers. [The website](docs/website.md)
- **Automations.** A queue doctor fixes stuck and failed downloads anywhere in Radarr and Sonarr, a bad-file check flags camera copies, cut-off files and wrong-language audio (replacing waits for your OK), missing episodes get searched for, and a health watch keeps an eye on the apps, disks and Plex remote access. Using Cleanuparr? The bot can listen to it instead of fixing the queue itself. [Automations](docs/automations.md)
- **Email and phone push.** Admin alerts and reports by email and the ntfy app (with approve buttons), and everyone chooses how they hear about their own requests. [Notifications](docs/notifications.md)
- **An admin page.** See what the bot is doing, its logs live (AI, Discord and everything else), switch automations and settings, and see which features are on and why. [Admin page](docs/admin-page.md)
- **Running the server.** A live status board, new-content announcements (off by default), Wizarr invites for trusted inviters, music accounts on Aurral, opt-in pings, and a welcome post. [Features](docs/features.md)

Two rules shape it:

1. **The bot is a thin shell.** Seerr, Radarr, Sonarr, Lidarr, Aurral and Wizarr do all the work. If the bot stops, nothing in the media pipeline notices. It only keeps a small SQLite file (who asked for what, tracker cards, a few settings).
2. **Friends are trusted with requests.** Requests go to Seerr with its admin key, so they're approved straight away. Things that delete files (redownloads, replacing a bad file) have limits, approvals and recycling bins.

## Quick start (Unraid)

1. Add the template: copy [`unraid/my-mediahub-bot.xml`](unraid/my-mediahub-bot.xml) to `/boot/config/plugins/dockerMan/templates-user/` (keep the name), then **Docker → Add Container → mediahub-bot**.
2. Fill in what you use: the Discord bot token and server ID (optional), and the URL and API key of each app. Put the bot on the same Docker network as your apps and use container names (`http://radarr:7878`), never `localhost`.
3. **Apply**, then open `http://<unraid-ip>:8787/healthz` to check it's up.
4. Point your apps' webhooks at the bot ([webhooks](docs/webhooks.md)), and in Discord run `/setup channels` and `/setup welcome`.

The full walk-through, including the Discord application, Docker Compose and running without Discord, is in [Install and set up](docs/install.md).

## Documentation

| Page | What's in it |
|---|---|
| [Install and set up](docs/install.md) | The Discord application (optional), settings, Docker networking, Unraid and Compose, running without Discord |
| [Webhooks](docs/webhooks.md) | Pointing Seerr, Tautulli, Radarr, Sonarr, Lidarr and Aurral at the bot; announcements |
| [Features](docs/features.md) | Every command, request trackers, the status board, invites, pings, redownloads, missing episodes, suggestions |
| [AI helper](docs/ai-helper.md) | Plain-language help through Open WebUI: where people talk to it, its tools, setting it up |
| [The website](docs/website.md) | Open WebUI with the bot's cards and live trackers, friends without Discord |
| [Automations](docs/automations.md) | Queue doctor, bad-file check, missing search, health watch |
| [Notifications](docs/notifications.md) | Email and phone push for admins and for everyone's own updates |
| [Admin page](docs/admin-page.md) | A page for you: what the bot is doing, live logs, switches, and which features are on |
| [Configuration](docs/configuration.md) | Every setting, generated from [`.env.example`](.env.example) |
| [Troubleshooting](docs/troubleshooting.md) | Common problems and fixes |
| [Development](docs/development.md) | How it's built, adding features, tests, CI and publishing |

Music in voice channels is a separate bot: [Nogref/music-bot](https://github.com/Nogref/music-bot).
