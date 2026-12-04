# The Open WebUI website

The same tools work when you and your friends chat with the model on the Open WebUI site itself, not just in Discord, and it's a full way in on its own: with no Discord at all, the website is where people request, follow and fix things.

## Setting it up

1. Turn on the bot's own commands ([step 5 of the AI helper setup](ai-helper.md#setting-it-up)).
2. In **Workspace → Models**, edit your model (e.g. `plex-assistant`): tick **mediahub-bot** under Tools, and untick the old arr and Plex MCP servers.
3. **Share the model with your friends** (its visibility in Workspace → Models). Open WebUI 0.13 also checks the **base model** it's built on: in Admin Settings → Models, open that base model and share it too, or friends get "Model not found".
4. Make their Open WebUI accounts. If they use Discord, link each one to their Discord account in Discord: `/admin web link account:<their name or email> member:@them` (the account box suggests the website's accounts as you type). Leave out `member` to link your own. `/admin web linked` lists links; `/admin web unlink` removes one.

## Who can do what

A **linked** account gets exactly what that member has in Discord: the same commands (`request_movie`, `missing`, `redownload_start`…), admin tools only for admins, and the same limits. Commands run as them, so a request on the website is their request. An account that **isn't linked** can only look things up (`find_title`, `library_search`, `recently_added`, `title_status`, `downloads`, `upcoming`, `recent_activity`), and the model is told to say an admin needs to link it.

### Friends without Discord

Run `/admin web access` once to let Open WebUI accounts work on their own, no Discord account needed:

- `who: Every Open WebUI account you've let in`: anyone with an account in Open WebUI. New sign-ups wait as *pending* until you approve them in Open WebUI (Admin → Users), and pending accounts get nothing, so this is safe as long as you make or approve the accounts yourself.
- `who: Only one Open WebUI group` with `group: <name>`: just the people you put in that group (Open WebUI → Admin → Users → Groups).
- `who: Only accounts linked to Discord`: the default (when the bot runs [without Discord](install.md#without-discord), the default is every account you've let in).

Those accounts get member powers: requests with live tracker cards, `/missing`, `/redownload`, `/report`, their own `/requests`, and the look-up cards. Open WebUI admins get admin powers. Discord-only commands (`/pings`, `/plex`, `/setup`) aren't offered to them. In admin logs and alerts they're named, e.g. **Alice** (website), instead of @mentioned, and nothing tries to DM them on Discord: the card in the chat is where they follow things, and the "it's ready" message comes by email (to their Open WebUI account's address) or phone push ([`/notify`](notifications.md)). `/admin web linked` shows who's in. An account linked to a Discord member always acts as that member instead.

### Link your own account too

Your Open WebUI account (the admin one) is an account like any other: until it's linked (`/admin web link account:<you>`, leaving out `member`) or let in with `/admin web access`, it only gets look-ups. The bot's log says so whenever an unlinked account chats: `ai: website account … isn't linked to a Discord member…`, with the command to run.

## Look-ups are cards too

"Do we have…?", "what's downloading?", "what's new?", "what's coming out?" and the details of one title come back as cards: posters (from Plex itself for what's on Plex), ✅ On Plex with library, quality and when it was added, **Watch** links straight into Plex, **Request** buttons for what isn't there yet (the card then turns into the live tracker), **Details** for the full story of a title, and **Search again** / **Retry the download** when something's stuck. The downloads card, and a title's card while it downloads, stay live with progress bars. Accounts that aren't linked get these cards too, but tapping their buttons needs a linked account.

## Cards and live trackers in the chat

On the website, whatever a command would post in Discord shows up in the chat as a card: the same embeds, posters, fields and buttons, drawn to match Open WebUI (light or dark). It's an [MCP App](https://modelcontextprotocol.io/extensions/apps), which Open WebUI 0.13 shows by itself; there's nothing to install.

- **Buttons work.** Tap a search result on a `/request` card and it's requested, just like in Discord. Menus, links and Refresh work too. A tap goes straight to the bot as the person looking at the card (only the card's owner and admins can see or press it). Buttons that open a form say to use Discord.
- **The request card becomes the live tracker.** No tracker card in Discord: the card in the chat goes from searching to downloading (with a progress bar and time left) to ✅ on Plex, checking every few seconds while something downloads and stopping once it's done. They still get the usual one-line "it's ready" message, so their phone buzzes: a Discord DM, or email / push for people who chose that with `/notify` (website-only people get email).
- **Reopening a chat** shows each card as it is now, not as it was.
- The model can press buttons too (`press_button`) when someone has already said which one, and the card updates in place. Cards are saved (`/data/bot.db`), so they keep working after a restart, and are cleared after 45 days.

If cards say *Invalid app binding*, Open WebUI's secret key changed (it keeps one in its data folder, or `WEBUI_SECRET_KEY`); ask again to get fresh cards.
