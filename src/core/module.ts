/**
 * The module contract. Every feature is a factory in src/modules/ that returns
 * a BotModule (or null when its env vars are missing). The registry merges
 * what modules contribute; deleting a module file and its line in
 * src/modules/index.ts removes the feature cleanly. See docs/development.md.
 */
import type {
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  MessageComponentInteraction,
  ModalSubmitInteraction,
  SlashCommandBuilder,
  SlashCommandSubcommandBuilder,
} from "discord.js";
import type { Client } from "discord.js";
import type { Config } from "../config.js";
import type { Store } from "./db.js";
import type { Services } from "../services/index.js";
import type { Notifier } from "../notify/notifier.js";
import type { Router } from "express";
import type { EventEmitter } from "node:events";
import type { Access, Gate } from "./access.js";
import type { RoleDirectory } from "./roles.js";
import type { TrackedRequest } from "./db.js";
import type { RqTracker } from "../requests/store.js";
import type { QueueFix } from "../auto/queueDoctor.js";

export interface AppContext {
  cfg: Config;
  store: Store;
  client: Client;
  services: Services;
  notifier: Notifier;
  roles: RoleDirectory;
  access: Access;
  /** In-process events between modules, e.g. "settings-changed" after /setup links. */
  bus: EventEmitter;
  /** Optional features offered by one module to another (set by the provider, read lazily). */
  hooks: Hooks;
}

export interface FixOutcome {
  fixed: boolean;
  /** For the member when fixed, for the admins when not. */
  summary: string;
  waiting?: boolean;
  /** The AI's whole answer (for callers that ask for their own verdict line). */
  text?: string;
}

/** A job for the AI helper from the automations or /report (see Hooks.aiTask). */
export interface AiTask {
  /** Unique per job, e.g. "auto:pick:radarr:12" (its conversation in Open WebUI). */
  key: string;
  /** What it's about, e.g. "Dune (2021)". */
  label: string;
  /** Who asked, for the log: "the queue doctor", "a report"… */
  by: string;
  /** The instructions. */
  text: string;
}

/** Fix a title's subtitles (Bazarr), by ref (movie/438631, show/1399). */
export interface SubtitleFix {
  ref: string;
  season?: number;
  episode?: number;
  problem: "missing" | "wrong" | "sync";
  language?: string;
}

export interface Hooks {
  /** The AI helper: try to unstick a request whose tracker has been stuck for a day. */
  stallFixer?: (r: TrackedRequest, t: RqTracker) => Promise<FixOutcome | undefined>;
  /** Someone is watching this request's tracker on the website: check it soon (throttled). */
  refreshTracker?: (requestId: number) => void;
  /** The AI helper: have a go at a stuck download the queue doctor has no rule for. */
  queueFixer?: (q: QueueFix) => Promise<FixOutcome | undefined>;
  /** The AI helper: any other job from the automations or /report (AUTO_AI_FALLBACK). */
  aiTask?: (job: AiTask) => Promise<FixOutcome | undefined>;
  /** The subtitles module: fix a title's subtitles (for the AI's fix_subtitles tool). Returns what happened. */
  subtitleFix?: (job: SubtitleFix) => Promise<string>;
  /** The automations: ask the admins to OK replacing a file (for the AI's flag_bad_file tool). Returns what happened. */
  flagBadFile?: (job: { ref: string; season?: number; episode?: number; reason: string }) => Promise<string>;
}

interface CommandBase {
  description: string;
  /** Shorthand for gate: "admin". */
  adminOnly?: boolean;
  /** Who may run it: admin, inviter (admins + INVITER_ROLE_ID) or music (Music opt-in). */
  gate?: Gate;
  execute(i: ChatInputCommandInteraction): Promise<void>;
  autocomplete?(i: AutocompleteInteraction): Promise<void>;
}

/** A top-level command with no subcommands, e.g. /stats. */
export interface CommandDef extends CommandBase {
  name: string;
  build?(b: SlashCommandBuilder): void;
}

/**
 * A subcommand, e.g. /request movie. Several modules may contribute to the same
 * parent (/request movie|series comes from Seerr, /request album from music).
 */
export interface SubcommandDef extends CommandBase {
  parent: string;
  parentDescription: string;
  /** Optional middle level, e.g. /admin redownloads pause. */
  group?: { name: string; description: string };
  name: string;
  build?(b: SlashCommandSubcommandBuilder): void;
}

export interface BotModule {
  name: string;
  commands?: CommandDef[];
  subcommands?: SubcommandDef[];
  /** Component handlers keyed by custom_id prefix (the text before the first ':'). */
  components?: Record<string, (i: MessageComponentInteraction) => Promise<void>>;
  /** Modal (pop-up form) submit handlers keyed by custom_id prefix. */
  modals?: Record<string, (i: ModalSubmitInteraction) => Promise<void>>;
  /** Express routes mounted on the webhook server. */
  routes?(router: Router): void;
  /**
   * Called once at startup for what doesn't need Discord (trackers, automations,
   * the website): straight away without Discord, else when Discord is ready (or
   * after two minutes if it isn't, so Discord being down never stops them).
   */
  startCore?(): Promise<void> | void;
  /** Called once the Discord client is ready (after startCore). Never runs without Discord. */
  start?(): Promise<void> | void;
  stop?(): Promise<void> | void;
}

export type ModuleFactory = (ctx: AppContext) => BotModule | null;
