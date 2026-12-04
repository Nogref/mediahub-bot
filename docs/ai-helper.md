# The AI helper (Open WebUI)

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
| `fix_subtitles` | 🔒 admins | Find, replace or re-time subtitles through Bazarr (needs `BAZARR_URL`) |
| `flag_bad_file` | 🔒 admins | Ask the admins to OK replacing a bad file (the same approval as the bad-file check; nothing is deleted until one says yes) |

None of them can delete files: `flag_bad_file` only asks. The automatic stall fixer uses them too, with the admin set, so it can pick a specific release when searching again isn't enough.

**"Do we have it?" comes from Plex itself**, not from Seerr's status (which can lag or be wrong). With `PLEX_URL` set, the bot keeps an index of every movie and show library, with the TMDB/TVDB/IMDb IDs Plex stores (older Plex agents included), re-read in the background every 10 minutes. A title in two libraries (say Movies and 4K Movies) shows once with both. Title matching forgives what people type: accents, punctuation, a missing "The", `&`/and, "Part 2"/"Part Two"/"Part II", words run together ("spiderverse"), small typos, and a year or "season 2" in the question. Numbers have to agree, so "Toy Story 3" is never a match for "Toy Story 4". Before it ever answers "not on Plex", the bot re-reads the library if it's more than a minute old and asks Plex's own search too (which knows alternate titles). The model is told not to say "we don't have it" until a second, looser search also comes up empty, and to name a close match (another year, a sequel, the US version) rather than say no.

**What it does.** Requests go through the bot (or Seerr), and the member gets the usual [DM tracker](features.md#request-trackers-how-members-hear-about-their-requests). For "why isn't it here yet?", it looks in Seerr and then Radarr/Sonarr (queue, history, search) and fixes what it can. When a tracker is stuck for a day, the AI gets one go at fixing it before the admins hear about it (`AI_STALL_FIXES`), and the [automations](automations.md#where-the-ai-helper-steps-in) hand it the problems their rules can't solve, plus a first look at each `/report`. It doesn't use app names with members, and it knows the bot's commands so it can point to them. Admins get a version that can name the apps and do admin jobs.

**Asking first.** The model is told to ask before anything big (replacing or deleting files, re-downloading something that's on Plex), and its yes/no questions get **Yes / No** buttons. For a guarantee that doesn't depend on the model, turn on Open WebUI's **Tool Permissions** (below): Open WebUI then pauses risky tool calls, and the bot shows **Go ahead / Don't** buttons. Only the person who asked, or an admin, can press them. Sending a new message instead counts as *Don't*.

**When it's down.** If Open WebUI can't be reached or takes longer than `AI_TIMEOUT_SECONDS` (300), members get a short note plus the command that most likely does what they asked. It's also on the status board as "AI helper".

## Setting it up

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
6. **Discord:** re-open the invite link from [section 1](install.md#1-discord-optional-developer-portal-setup) so the bot gets *Create Private Threads* and *Send Messages in Threads*. Optionally turn on **Message Content Intent** (Developer Portal → Bot) so members don't have to @mention the bot in its threads. Admins see private threads if their role has Administrator or *Manage Threads*.

On startup the log says `ai: connected to Open WebUI 0.13.x, model …` and lists the tool IDs, or explains what's wrong (wrong model ID, unreachable, no member tools). With Plex set up it also says `ai: indexed Plex for the helper: 1204 movies and 312 shows in …`.
