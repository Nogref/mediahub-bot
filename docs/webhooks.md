# Webhooks: pointing your apps at the bot

Every sender posts JSON to:

```
http://mediahub-bot:8787/webhook/<service>?secret=<WEBHOOK_SECRET>
```

`<service>` is one of `seerr`, `tautulli`, `radarr`, `sonarr`, `lidarr`, `aurral` or `cleanuparr`. Instead of `?secret=`, a sender can present the secret as an `X-Webhook-Secret: …` or `Authorization: Bearer …` header. Every setup below has a **Test** button. A test shows up as a small "webhook connected" notice in the admin channel.

**Public announcements are off by default.** With them off, webhooks still feed the admin notices and make request trackers update straight away, but nothing new is posted in the announcements channel. Turn them on with `/setup announcements mode:on`.

When they're on, events are batched: everything that arrives within `NOTIFY_BATCH_SECONDS` (60 s) becomes **one message per channel**. One item gets a full card with its poster. Several get a single summary ("🆕 7 new additions", grouped into Movies / TV / Music, with episode runs collapsed to `S02E01–E05`). The same title reported by several apps, say Radarr and then Seerr and then Tautulli, is announced once. **Playback events are never posted.**

## Seerr (recommended: the most reliable "it's on Plex" signal)

Settings → Notifications → **Webhook**

- **Enable Agent**: on
- **Webhook URL**: `http://mediahub-bot:8787/webhook/seerr?secret=…`
- **JSON Payload**: leave the default
- **Notification Types**: **Media Available**, **Issue Created** (posted to the admin channel) and **Issue Resolved** (DMs whoever reported it with `/report`). Optionally **Media Failed** (admin channel)

## Tautulli (recently added + Plex up/down)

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

## Radarr and Sonarr (optional)

Settings → Connect → **+ → Webhook**: URL `http://mediahub-bot:8787/webhook/radarr?secret=…` (or `/sonarr`), Method **POST**. Turn on:

- **On File Import** (older versions call it *On Import* / *On Download*). Upgrades are skipped.
- **On Health Issue**, **On Health Restored** and **On Manual Interaction Required** go to the admin channel.

Imports make the requester's tracker check straight away (and are announced, if announcements are on). If you already use the Seerr or Tautulli webhooks you can skip these, unless you want faster tracker updates or the health alerts.

## Bazarr (optional): `/subtitles`

`BAZARR_URL` and `BAZARR_API_KEY` (Bazarr → Settings → General → Security), plus `BAZARR_LANGUAGE` for the language to get when nobody says which (default `en`). Bazarr has to use the same Radarr and Sonarr as the bot. Subtitles from the subtitle sites go through Bazarr's own providers and blacklist, so "wrong or bad" never brings the same file back. Members can ask for the same fix on the same title once every 2 minutes (the sites limit how often they can be asked); admins any time.

## Lidarr

Settings → Connect → **+ → Webhook**: URL `http://mediahub-bot:8787/webhook/lidarr?secret=…`, Method **POST**. Turn on:

- **On Release Import**. This updates the requester's tracker straight away (and announces the album, if announcements are on), because Aurral and Navidrome index the same music folder.
- Optionally **On Health Issue**, **On Health Restored**, **On Download Failure** and **On Import Failure**, which go to the admin channel.

## Aurral

Settings → Notifications → Webhooks → **Add**

- **URL**: `http://mediahub-bot:8787/webhook/aurral?secret=…`
- **Body** (a body makes Aurral send a POST):
  ```json
  {"event":"$event","artist":"$artistName","album":"$albumName","title":"$title","message":"$message"}
  ```
- **Events**: **Request available**. The bot ignores the others (track added, flows, discovery, artist added), so leave them off.
- Use **Send test** to check it.

## Cleanuparr (if it cleans your queue)

Cleanuparr can't send a plain webhook, so the bot answers as if it were a **Gotify** server. What it does with the events is in [Automations](automations.md#working-with-cleanuparr).

Settings → Notifications → **Add → Gotify**

- **Server URL**: `http://mediahub-bot:8787/webhook/cleanuparr` (Cleanuparr adds `/message?token=…` itself)
- **Application Token**: your `WEBHOOK_SECRET`
- **Events**: **Queue item deleted** and the **strike** events (failed import, stalled, slow, errored). The bot ignores the rest, so they can stay off.
- Press **Test**: a "Cleanuparr is connected" notice shows up in the admin channel.

If you already get Cleanuparr's own notifications in a Discord channel, you'll now hear about removals from the bot as well; turn one of them off. Apprise in API mode works too: server URL `http://mediahub-bot:8787/webhook/cleanuparr`, key = your `WEBHOOK_SECRET`.

## Wizarr

Wizarr doesn't post to the bot. The bot calls Wizarr's REST API with `WIZARR_URL` and `WIZARR_API_KEY`, which you create under Wizarr → Settings → **API Keys**. Set `WIZARR_PUBLIC_URL` to the address your friends open, so invite links work outside your network.
