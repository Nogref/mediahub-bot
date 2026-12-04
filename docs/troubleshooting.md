# Troubleshooting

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
