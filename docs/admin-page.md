# The admin page

A page for you, the server owner, at `http://<unraid-ip>:8787/admin`, on the same port as the webhooks. It works on a phone too.

## Turning it on

Set `ADMIN_PASSWORD` in the container settings (or `bot.env` in the data folder) and restart. Without a password the page is off. Signing in keeps you signed in for 30 days on that browser; changing the password signs everyone out. Five wrong passwords from one address lock it out for 15 minutes.

It's meant for your home network. To reach it from outside, put it behind a reverse proxy with HTTPS (the sign-in cookie is then marked secure automatically) rather than opening the port.

## What's on it

**Overview**
- The bot: how long it's been up, its version and memory.
- Discord: connected or not, as whom, on which server, and whether the commands registered (or "off" without Discord).
- The AI helper: the model, whether the website tools are on, who can use the bot on the website, and a link to Open WebUI.
- Where admin alerts go, with a **Test** button.
- Every service, up or down, with how long it took to answer (checked at most every 30 seconds).
- The [automations](automations.md): on or off, their last run and what it did, with **Run now**.
- Bad files waiting for your OK, with **Replace** and **Keep**.

**Logs**: everything the bot logs, live. Filter by area (AI, Discord, automations, requests, webhooks, notify…), by level, or by text. AI lines like `ai: answered Bob (dm) · chat …` link to that conversation in Open WebUI; Discord lines show who ran which command and pressed which button. The page keeps the last 5,000 lines in memory, and every line also goes to a file per day in the data folder (`logs/bot-YYYY-MM-DD.log`, kept for `LOG_KEEP_DAYS`, 14 by default), so you can look further back after a restart.

**Settings**
- Switches that apply straight away: each automation, new-content announcements, redownloads (paused, approve first, linked Plex account required), reviewing suggestions first, and who can use the bot on the website. They're the same switches as the `/admin` and `/setup` commands, so changing one in either place changes both.
- **Features**: every feature, on or off, and why the off ones are off ("needs Wizarr"). You can switch a feature that's on to off (and back); that applies after you restart the container, and a feature that's off isn't loaded at all (no commands, no timers).
- **Settings in use**: everything from the container settings and `bot.env`, with passwords, keys and tokens hidden. Change those in the container settings and restart; [Configuration](configuration.md) lists them all.

## Notes

- Only one password, so only you: it isn't tied to Discord or Open WebUI accounts.
- Every change from the page is logged (`admin: …`), and so are sign-ins and wrong passwords.
- Changes need a header only the page itself sends, so another site can't make your browser change anything.
