# Email and phone push

Set up email (`SMTP_*`) and/or phone push ([ntfy](https://ntfy.sh): `NTFY_*`) and the bot uses them for two things: alerts for the admins, and everyone's own updates. Neither needs Discord.

## Admin alerts

Everything that goes to the admin channels in Discord also goes to `ADMIN_EMAIL` and the `NTFY_TOPIC` phone topic: the apps' health issues and failed downloads (from [webhooks](webhooks.md)), services going down and coming back (the status checks), requests that are stuck or were given up on, and the [automations](automations.md)' reports.

- **Email** collects them into one message every `ALERT_DIGEST_MINUTES` (5), from `ALERT_EMAIL_LEVEL` up (everything, by default).
- **Push** sends each one straight away from `ALERT_PUSH_LEVEL` up (warnings, errors and things waiting for you, by default), at a higher priority for errors.
- **Anything waiting for your OK** (a [bad file](automations.md) to replace) goes out at once on both. With `BOT_PUBLIC_URL` set, it carries **Replace it** / **Keep it** buttons: in the ntfy app they act straight away; in an email they open a page with the button on it (mail scanners that open links don't change anything). The links are signed, work once and expire after 7 days. Without `BOT_PUBLIC_URL`, use `/admin auto approvals` in Discord or on the website.
- The same alert from a webhook or the status checks isn't sent twice within 30 minutes.

`/admin alerts` shows where alerts go; `/admin alerts test:True` sends a test to each.

To cut the email down to problems and approvals, set `ALERT_EMAIL_LEVEL=warn`. Levels, lowest first: `info` (everything: fixes, reports), `ok` (things that recovered), `warn`, `error`, `action` (only things waiting for your OK).

## Everyone's own updates (`/notify`)

The messages people get about their own requests ("it's on Plex now", "the download is stuck, the admins know", redownloads and missing searches finishing, `/report` fixed, suggestions answered) normally come as a Discord DM. With `/notify`, each person chooses:

| `send_to` | Updates go to |
|---|---|
| Discord DMs | Discord (the default for Discord members) |
| Email | Email: the address they give with `email:`, or their Open WebUI account's address |
| Phone push | Their own ntfy topic. `push_topic: new` makes a private one and says how to subscribe |
| Everywhere I've set up | All of the above that they've set up |

- **Website people** (using the [website](website.md) without Discord) get email by default, to their Open WebUI account's address.
- **Discord DMs closed?** Updates fall back to their push topic or email if they've set one up.
- **Logins** (like Aurral passwords) only ever go by Discord DM, never email or push.
- `/notify test:True` sends a test. `/notify` only appears once email or push is set up on the server.

## Setting it up

**Phone push (ntfy):** install the ntfy app (Play Store, F-Droid or App Store; see [ntfy.sh](https://ntfy.sh)), tap **+** and subscribe to a long, random topic name (e.g. `mediahub-admin-k3j9x2`), then set `NTFY_TOPIC` to it. On the free ntfy.sh server, anyone who knows a topic's name can read it, so keep it unguessable; or run your own ntfy server and set `NTFY_URL` (and `NTFY_TOKEN` if it needs a login). Setting just `NTFY_URL` offers push to people without sending admin pushes.

**Email:** any SMTP account works. Set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` (e.g. `MediaHub <bot@example.com>`) and `ADMIN_EMAIL` (comma-separated). Port 587 upgrades with STARTTLS; port 465 uses TLS from the start (`SMTP_SECURE=true`, the default for 465). With Gmail, use an [app password](https://support.google.com/accounts/answer/185833) and `smtp.gmail.com`, port 587.

**Approve buttons:** set `BOT_PUBLIC_URL` to the bot's address as your phone reaches it: a reverse-proxy address like `https://bot.example.com`, or `http://<unraid-ip>:8787` if you only approve from home. The links need no login because each one is signed. The same port also serves webhooks and the AI tools (`/mcp`, each behind its own secret or key) and `/healthz`; behind a reverse proxy you can expose just `/auto/approve/`.

`SERVER_NAME` sets what the emails call your server (default: the Discord server's name). All settings: [Configuration](configuration.md#email-smtp-admin-alerts-and-people-who-choose-email-with-notify).
