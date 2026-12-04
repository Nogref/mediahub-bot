# Development

How the bot is put together, how to change it, and how it's tested and released. For running it, see [Install and set up](install.md).

```bash
npm install
npm test          # builds, then runs every test against mock Seerr/Radarr/Sonarr/Lidarr/Aurral/Wizarr/Plex/Open WebUI
npm run lint      # types, formatting (Prettier) and the Unraid template; CI runs this too
npm run format    # fix formatting
npm run build && node --env-file=.env dist/index.js
```

Set `LOG_LEVEL=debug` to see each webhook and API call. Start log lines with their area (`ai: …`, `discord: …`, `auto: …`): the [admin page](admin-page.md) filters on it. Logs mask API keys and tokens in URLs, and shorten email addresses.

## The big picture

The bot is a **thin shell** around the media apps: Seerr, Radarr, Sonarr, Lidarr, Aurral and Wizarr do the real work, and the bot only remembers what it needs to keep people posted (a small SQLite file). If it stops, nothing in the media pipeline notices.

People reach it four ways, and all four end up in the same code:

```mermaid
flowchart LR
  subgraph ways in
    D[Discord<br/>slash commands, buttons, DMs]
    W[Open WebUI website<br/>chat + cards]
    H[Webhooks<br/>Seerr, *arr, Tautulli, Aurral]
    L[Email / push links<br/>approve or keep]
  end
  D --> R[Registry<br/>commands, buttons, gates]
  W -->|MCP /mcp| BT[BotTools<br/>stand-in interactions]
  BT --> R
  R --> M[Feature modules<br/>src/modules]
  H --> N[Notifier<br/>batching, dedupe]
  L --> A[Automations<br/>src/auto]
  M --> S[(SQLite)]
  M --> APPS[Seerr · Radarr · Sonarr · Lidarr · Plex · …]
  A --> APPS
  N --> O[Outbox<br/>email + ntfy]
  M --> O
  A --> O
  N --> D
  M --> D
```

- **Discord** interactions go through `core/registry.ts`, which merges every module's commands and routes buttons by the `custom_id` prefix.
- **The website** talks MCP to `/mcp` (`ai/botTools.ts`). Each command a person runs there becomes a *stand-in interaction* (`ai/virtual.ts`) that the same registry handles, so modules don't know or care where a command came from. What a command would post in Discord becomes a card in the chat (`ai/webCards.ts`, drawn by the MCP App in `ai/cardApp.ts`).
- **Webhooks** (`webhooks/*.ts` parse each sender) turn into events for the `Notifier`, which batches announcements, posts admin alerts, and nudges request trackers.
- **The outbox** (`notify/outbox.ts`) sends email and ntfy pushes. Admin alerts go there from the notifier, the status checks, the trackers and the automations; personal updates go through `dm()` in `core/discord.ts`, which asks the outbox where each person wants them.

## Startup

`src/index.ts`, in order: settings (`config.ts`, plus `bot.env` in the data folder) → SQLite store → outbox → service clients → the Discord client (not logged in yet) → every module's factory → the command registry → the web server (webhooks, `/mcp`, `/healthz`, approve links).

Then each module's **`startCore()`** runs: the trackers, automations, status checks and AI housekeeping. Without Discord that happens straight away; with Discord it happens once Discord is ready, or after two minutes if it isn't (so Discord being down never stops them). **`start()`** runs only once Discord is ready, for things that need it (posting boards, reading intents).

## Modules

Each feature is one file in `src/modules/` exporting a **factory**: `(ctx: AppContext) => BotModule | null`. Returning `null` when what it needs isn't configured means the feature simply doesn't exist: no commands, no timers. `src/modules/index.ts` is the list; delete a line (and its file) to remove a feature.

`AppContext` (`core/module.ts`) is what a factory gets: `cfg`, `store`, `client`, `services`, `notifier`, `roles`, `access`, `bus` (in-process events between modules) and `hooks` (optional features one module offers another, e.g. the AI helper's stall fixer).

A `BotModule` can contribute:

| Field | Purpose |
|---|---|
| `commands` | Top-level slash commands (`/stats`) |
| `subcommands` | Subcommands; several modules can share a parent (`/request movie` from one module, `/request album` from another; `/admin …` from many) |
| `components` | Button and menu handlers, keyed by the `custom_id` prefix before the first `:` |
| `modals` | Form submit handlers, keyed the same way |
| `routes(router)` | Express routes on the web server |
| `startCore()` | Background work that doesn't need Discord (see Startup) |
| `start()` / `stop()` | Discord-only startup, and shutdown |

`gate: "admin" | "inviter" | "music"` on a command restricts who can run it, checked once in the registry before your handler runs; `/help` hides gated commands from people who can't use them. Every handler runs inside a try/catch, so a thrown error (including an `ApiError` from a timeout or a service that's down) becomes a friendly private reply, not a crash. Commands work on the website with no extra code, as long as they reply through the interaction (not by posting in a channel).

### Writing one: `/coming` from Sonarr's calendar

(The AI already has an `upcoming` tool; this is just the shape of a module.)

```ts
// src/modules/coming.ts
import { EmbedBuilder, MessageFlags } from "discord.js";
import { Colors, ts } from "../core/discord.js";
import type { ModuleFactory } from "../core/module.js";
import { ArrApi } from "../redownload/arr.js";

export const coming: ModuleFactory = ({ cfg }) => {
  if (!cfg.sonarr?.apiKey) return null; // feature off unless configured
  const sonarr = new ArrApi("Sonarr", `${cfg.sonarr.url}/api/v3`, cfg.sonarr.apiKey);

  return {
    name: "coming",
    commands: [
      {
        name: "coming",
        description: "Episodes airing in the next 7 days",
        execute: async (i) => {
          await i.deferReply({ flags: MessageFlags.Ephemeral });
          const start = new Date().toISOString();
          const end = new Date(Date.now() + 7 * 86_400_000).toISOString();
          const eps = await sonarr.call<Array<{ airDateUtc: string; seasonNumber: number; episodeNumber: number; title: string; series?: { title: string } }>>(
            "/calendar",
            { query: { start, end, includeSeries: true } },
          );
          const lines = eps.map((e) => `${ts(Date.parse(e.airDateUtc), "f")} · **${e.series?.title ?? e.title}** S${e.seasonNumber}E${e.episodeNumber}`);
          await i.editReply({ embeds: [new EmbedBuilder().setColor(Colors.info).setTitle("📅 Coming up").setDescription(lines.join("\n") || "Nothing this week.")] });
        },
      },
    ],
  };
};
```

Add it to `moduleFactories` in `src/modules/index.ts` and restart: commands are re-registered on every start, `/help` lists it, and the website's AI gets it as a tool (`coming`) automatically.

### Adding a webhook source

Write a parser in `src/webhooks/<name>.ts` that turns the payload into `InboundEvent[]`: `media` events (announcements; `confirms: true` if the event proves the item is watchable) or `alert` events (admin notices). Add it to `webhookParsers` in `src/webhooks/index.ts`. It's served at `/webhook/<name>` straight away, with the secret check, batching, dedupe, email/push for alerts and request-tracker nudges handled for you.

### Adding an AI tool

The bot's own look-up and fix tools live in `src/ai/arrTools.ts` (and `playback.ts`); `src/ai/tools.ts` is their contract. A tool is an `ExtraTool`: a name, a description and JSON schema for the model, flags (`adminOnly`, `action` for anything that changes something, `card` if it draws a card on the website), and `run(args, ctx)` returning text for the model and optionally a `card` (see `ai/lookupCards.ts`) and `live: { poll }` to keep the card fresh. Throw `ToolError` for an expected problem with a next step; the model sees the message as-is. Add it to the `extra` list in `modules/aiHelper.ts`. Commands don't need this: every slash command is already a tool.

### Adding an automation

An automation is an `AutoJob` (`src/auto/runner.ts`): a key, name, schedule, an `AUTO_*` default and `run(manual)`, returning a `Report` (or nothing when there's nothing to say). The runner handles the on/off switch, scheduling without overlap, `/admin auto run`, and sends reports to the log channel, email and push. Keep the logic in a class in `src/auto/` that takes its dependencies (apps, store, a clock) so it can be tested against a fake server, and add the job in `modules/automations.ts`. Anything that deletes a file must go through `Approvals` and `flag()`, never act on its own.

## Conventions

- **Helpers** shared everywhere live in `core/util.ts` (sizes, times, `sleep`, `repeat` for timers that never overlap, HTML escaping) and `core/discord.ts` (`dm`, `sendableChannel`, `respond`, colours, timestamps). Use them rather than writing another copy.
- **Talking to people:** `mention(id)` instead of `<@id>` (website people have IDs like `web:<account>` and are shown by name), `pingable()` for `allowedMentions`, and `dm()` for personal updates (it handles email/push and closed DMs). Pass `{ discordOnly: true }` for anything secret, like a password.
- **Admin notices:** post to `logChannelOf(cfg)` and call `alertAdmins()` so email/push get it too.
- **Calling an app:** `request()` from `core/http.ts` (timeouts, readable `ApiError`s), or `ArrApi` for Radarr/Sonarr/Lidarr. Never put a key in a URL you log.
- **State:** small things go in the key/value table (`store.kvGet` / `kvSet`, JSON); anything with many rows gets a table and a store class (see `redownload/store.ts`). Statements are compiled once and reused automatically.
- **Words:** messages to members never name Radarr, Sonarr, Seerr, Lidarr or Aurral, and avoid jargon ("finding a copy", not "searching indexers"). Admin messages can be specific.
- **Formatting:** Prettier, 160 columns (`npm run format`). TypeScript is strict, including unused locals and parameters.

## What's stored

Everything lives in `/data/bot.db` (SQLite, WAL mode).

| Table | What |
|---|---|
| `requests` | Who requested what (from `/request`, the website, the AI and the Seerr site), for trackers and "it's ready" messages |
| `request_trackers` | Each request's live tracker state and where its card is |
| `redownload_jobs`, `plex_links` | `/redownload` jobs, and which Plex account each member linked (never their Plex sign-in) |
| `missing_jobs` | `/missing` searches |
| `invites`, `aurral_accounts` | Wizarr invite nicknames, and which Aurral account belongs to whom |
| `reports` | `/report` issues, to DM the reporter when fixed |
| `suggestions`, `suggestion_votes` | `/suggest` ideas and 👍s |
| `web_cards` | Cards shown on the website (cleared after 45 days) |
| `service_state` | The status board's last known up/down states |
| `kv` | Settings made from Discord (`/setup`), the status board message, ping roles, website accounts and access, notification preferences (`notify.people`), automation state (`auto.*`), approvals and the key that signs approve links |

## Layout

```
src/
  index.ts              startup (see above) and shutdown
  config.ts             settings from the environment / bot.env; unconfigured services become undefined
  core/                 http (timeouts, ApiError), db (SQLite), registry (commands and routing), access gates,
                        ping roles, Discord helpers (dm, channels, replies), people (website IDs), util, logger
  services/             one thin API client per app (Seerr, Plex, plex.tv, Lidarr, Aurral, Wizarr, Bazarr, Open WebUI…)
  modules/              one file per feature (see the table in docs/features.md)
  requests/             request trackers: progress from the apps, the state machine, the tracker card
  redownload/           /redownload: app adapters (also used by others), release picking, limits, jobs, trackers
  missing/              /missing: finding gaps, searching, the job state machine
  auto/                 automations: runner, queue doctor, bad-file check, missing search, health watch, approvals
  notify/               event types, the batching notifier, embed rendering, the outbox (email + ntfy)
  ai/                   AI helper (conversations, prompts, Discord formatting), the bot's commands and tools as an MCP
                        server (botTools, virtual, tools, arrTools, playback), the Plex index, website cards and accounts
  webhooks/             one payload parser per sender
  admin/page.ts         the admin page's HTML (modules/adminPage.ts serves it and its API)
  web/server.ts         Express: /webhook/:service, /mcp, /auto/approve, /admin, /healthz
test/                   node:test suites; mock*.mjs are fake versions of the apps
scripts/                Unraid template generator, docs checks
docs/                   these pages
unraid/                 Unraid template + icon
.github/                CI (lint → test → build → smoke-test → push to GHCR), Dependabot
docker-entrypoint.sh    fixes /data ownership for PUID:PGID, then drops root
```

## Tests

`npm test` builds and runs `test/*.test.mjs` with Node's built-in test runner. The tests run the real modules against small fake servers (`test/mockUpstream.mjs` for Seerr, Lidarr, Aurral, Wizarr and Plex; `mockArr.mjs` for Radarr and Sonarr; `mockOpenWebUI.mjs`) and a fake Discord client (`helpers.mjs`), so whole flows are covered: a request from `/request` to "it's ready", redownloads and missing searches end to end, the website's cards and buttons, the automations, email and push. `automations.test.mjs` has its own tiny fake of Radarr, Sonarr, Plex and ntfy.

New behaviour gets a test next to its neighbours. Tests import from `dist/`, so `npm test` always builds first.

## Publishing

`.github/workflows/docker.yml` runs on every push and pull request:

1. **test**: `npm ci`, `npm run lint` (types, formatting, the Unraid template matches `.env.example`), and the full test suite.
2. **image** (on `main` and `v*` tags only): builds the image, **smoke-tests it** (native modules load, the container drops to uid 99, and with no settings at all it starts without Discord and answers `/healthz`), then pushes to `ghcr.io/<owner>/mediahub-bot` with tags `latest`, the short commit SHA, and the version for `v1.2.3`-style tags.

Change `.env.example` → run `node scripts/gen-unraid-template.mjs` (it also regenerates [configuration.md](configuration.md)) → commit both. The template is deliberately named `my-mediahub-bot.xml`, the same file Unraid saves your values into, so copying it in can never leave a second, blank copy behind. Unraid doesn't add new template variables to an existing container, which is one reason most settings that change often live in Discord (`/setup`) instead. Dependabot opens weekly PRs for npm updates, grouping discord.js packages so they stay in step.
