# Install and set up

How to get the bot running: an optional Discord application, the settings, Docker networking, and installing on Unraid (or with Docker Compose). Then point your apps at it with [webhooks](webhooks.md).

You can skip Discord entirely: see [Without Discord](#without-discord). Every other service is optional too; the bot only offers what's configured.

## 1. Discord (optional): developer portal setup

Skip this section to run [without Discord](#without-discord).

1. Go to <https://discord.com/developers/applications> → **New Application**, and give it a name.
2. **Bot** tab → **Reset Token** → copy it into `DISCORD_TOKEN`.
   Leave the **Privileged Gateway Intents** (Presence, Server Members, Message Content) **off**. The bot uses slash commands. It connects with the `Guilds` and `GuildMessages` intents (so commands-only channels can remove messages, and the AI helper can answer @mentions), plus `DirectMessages` when the AI helper is on. The one exception: with the [AI helper](ai-helper.md), turn **Message Content Intent** on if you want members to chat in its private threads without @mentioning the bot each time. The bot checks this setting at startup and only asks for it when it's on.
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

Every push to `main` builds an image and publishes it as **`ghcr.io/nogref/mediahub-bot:latest`** (see [Publishing](development.md#publishing)). Unraid just pulls it, with no building on the server.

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

A healthy start logs the configured services, the enabled modules, which automations are on, where admin alerts go, `logged in as …` and `registered N command(s)`. `GET http://<host>:8787/healthz` returns `{"ok":true,"discord":"connected"}` (`"off"` without Discord), and the container's Docker health check uses it too.

**After the first start**, do the rest from Discord (it's stored by the bot, so the Unraid template can stay short). Without Discord, skip this; the [website](website.md) is where people use the bot.

1. `/setup channels announcements:#new-stuff status:#server-status admin:#admin`
2. `/setup welcome channel:#start-here` posts the welcome post, which has a ping-settings button. Then edit it with `/setup edit post:welcome`.
3. Optional: `/setup links aurral:https://music.example.com plezy_relay:https://relay.example.com`, `/setup stats channel:#…`, `/setup plezy channel:#…`
4. `/setup show` lists everything that's set.

## Without Discord

Leave `DISCORD_TOKEN` empty and the bot runs for everything else: the request trackers (on the [website](website.md) cards, and by email/push), the automations, webhooks, the status checks, the Open WebUI tools and the AI helper on the website. Website accounts can act on their own straight away (the default for `/admin web access` becomes *everyone* Open WebUI has let in; Open WebUI admins are the bot's admins), and the bot's commands still run for them as cards, including `/admin auto`, `/notify` and the rest. `/healthz` shows `"discord": "off"`.

The same goes when Discord *is* set up but isn't there: if the token is wrong the bot logs it and carries on, and if Discord is down at start-up the trackers and automations start anyway after two minutes. Discord comes back with a restart (or by itself, once it connects).
