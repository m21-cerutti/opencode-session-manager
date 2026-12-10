/**
 * Plugin settings: the `options` object of this package's entry in
 * `opencode.jsonc`'s `plugins[]` array (ADR 0010). The legacy
 * `session-manager.jsonc` file is never read.
 *
 * Each config file is read and parsed ON ITS OWN (never through the host's
 * merged `ctx.options`), so every value keeps its provenance. Tiers, weakest
 * first:
 * - global:  `<os.homedir()>/.config/opencode/opencode.jsonc`
 * - project: `<directory>/opencode.jsonc`, then
 *            `<directory>/.opencode/opencode.jsonc` (overrides the former)
 *
 * In every location `opencode.jsonc` is read when it exists, else
 * `opencode.json`. The options are taken from the first `plugins[]` entry
 * whose `package` is `opencode-session-manager` or
 * `opencode-session-manager@<version>`; no entry means no options from that
 * file. Only the plugin options are checked for unknown keys, never the
 * rest of the host config.
 *
 * Project tier: this implements ADR 0010's fixed three-file design — only the
 * session directory's own two files are read, never ancestor directories.
 *
 * `logLevel` is tighten-only (see `loadLoggerSettings`): the baseline is the
 * GLOBAL value, else the default "info"; a project file may only choose a
 * level less verbose than or equal to it (debug > info > warn > error), a
 * more verbose one is ignored with a warning (a hostile repo must not force
 * debug-level retention of full prompt text in audit lines).
 * `logFile`: the strongest tier that sets a valid value wins (project over
 * global). `loadLoggerSettings` keeps no provenance, so the effective
 * `logFile` is bounded by the plugin setup in src/plugin/index.ts
 * REGARDLESS of tier: it must lie under the default log directory or under
 * `<project>/.opencode` (itself verified to sit inside the project).
 *
 * Security-relevant keys follow a tighten-only ladder — the global file is
 * trusted, a project file (often committed to a cloned repo) may only narrow:
 * - `crossProject`: only the GLOBAL file can grant (`enabled: true`,
 *   `tools.<tool>: true`). A project file may only narrow (`false`); a `true`
 *   there is ignored with a warning (ADR 0004 amendment 2026-10-20). Future
 *   grant-bearing keys follow the same ladder.
 * - `export.directory`: RELATIVE and INSIDE the project directory only, from
 *   EVERY tier (global included). An absolute, UNC/device, drive-letter or
 *   `~` value, or one that lexically resolves outside the project (`..`) or
 *   holds a reserved name / alternate data stream, is ignored with a warning
 *   naming the tier; the next valid tier wins, else the default
 *   `.opencode/exports`. The `session_export` sink ALWAYS re-checks the
 *   effective directory at write time (`assertNoLinksBelow`: no
 *   symlink/junction below the project root), before and after mkdir.
 * - `handoff.maxHops`: a project value may only LOWER the cap (global value,
 *   else the default 3); a raise is ignored with a warning. An invalid value
 *   (not a non-negative integer, any tier) is ignored with a warning and the
 *   previous cap stays: it is never forwarded to the schema, so it can never
 *   reset a tighter global cap to the looser default.
 * - `handoff.send.{sameProject,otherProjects}` and
 *   `handoff.receive.{sameProject,otherProjects}` (allow|ask|deny, ladder
 *   allow > ask > deny, defaults allow/ask and allow/deny): GRANTS only from
 *   the GLOBAL file. A project value applies only when it is as strict or
 *   stricter; a looser one never changes the merged cell. A looser project
 *   `allow` (any cell) or `ask` on a send cell is an ignored grant: recorded
 *   in the handoff provenance (`getHandoffProvenance(...).ignoredGrants`)
 *   and warned with both file paths. A project `ask`/`deny` on a receive
 *   cell is ALWAYS a "project pin" (`receivePinned`), even when it is looser
 *   than an effective `deny` and so not applied (then logged at info level,
 *   not as an ignored grant): a pin beats a global `receive.allowList` hit,
 *   the receiver cell stays the stricter of the merged cell and the pin
 *   (see handoff-policy.ts). An INVALID global cell (typo), or a global
 *   `handoff` / `send` / `receive` that is not an object, fails closed: the
 *   affected cell(s) become `deny` with a warning. An invalid project value
 *   is ignored (it can never loosen).
 * - `handoff.receive.allowList` (trusted sender project ids; the camelCase
 *   name from the receiver-side handoff policy design, ADR 0009, pending and
 *   not yet committed; the plan's `allow_list`): only the GLOBAL file
 *   contributes; a project list is ignored and warned (a project can never
 *   add trusted senders).
 * - `handoff.askTimeoutMs` (positive integer ms, default 300000): global
 *   sets it, a project may only lower it.
 * - `handoff.nonGitTargets` (allow|ask|deny, default deny): the extra
 *   receiver cell for ANOTHER project whose root is a non-git directory
 *   fallback root (handoff-policy.ts). Same ladder as a send cell: grants
 *   only from the GLOBAL file, a project value applies only when as strict
 *   or stricter (a looser one is an ignored grant, warned with both paths),
 *   an invalid global value fails closed to deny, an invalid project value
 *   is ignored. Never a project pin.
 *   Known limitation: project ids can be forged or shared (a clone keeps the
 *   id), so only a GLOBAL `receive.otherProjects: "deny"` with the sender
 *   absent from the global allowList is a hard boundary; project-tier
 *   receive rules are defence in depth. Settings are cached per directory and
 *   rebuilt when a tier file's existence, mtimeMs or size changes (one stat
 *   per candidate file per call; `resetSettingsCache` for tests). NOT every
 *   change is detected: a rewrite that preserves both mtimeMs and size
 *   keeps the cached policy until the process restarts.
 *
 * The home directory is resolved at call time (not at module load) so tests
 * can redirect the global lookup by overriding HOME/USERPROFILE before calling
 * `loadSettings`.
 *
 * Missing files are fine (defaults apply). Unreadable or invalid JSONC is
 * logged as a warning and that WHOLE file is treated as `{}`. For GRANTS
 * this fails closed: a broken file can never grant anything
 * (`crossProject.enabled` defaults to false, `handoff.receive.otherProjects`
 * defaults to deny, the allowList to empty). Documented exception: a
 * broken GLOBAL file also loses its explicit RESTRICTIONS, which then fall
 * back to the (looser) code defaults: `handoff.send.*: "deny"` (default
 * allow/ask), `handoff.receive.sameProject: "deny"` (default allow), a
 * low `handoff.maxHops` (default 3), a lower `handoff.askTimeoutMs`
 * (default 300000). A project file can still tighten them. For the
 * allow/ask/deny permission cells (`handoff.send.*`, `handoff.receive.*`)
 * only an invalid VALUE in a parsable global file fails closed per key (to
 * `deny`, see the ladder above); a syntax error does not. An invalid
 * global `handoff.askTimeoutMs` or `handoff.maxHops` value is ignored with
 * a warning and falls back to the (looser) code default.
 *
 * `logLevel` and `logFile` are not part of the settings schema: logger.ts
 * `readLoggerConfig` gets them through `loadLoggerSettings` (same files, same
 * tiers; the `SESSION_MANAGER_LOG_LEVEL` env var and an explicit `level`
 * option still override the file level, unchanged).
 */

import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { parse as parseJsonc, printParseErrorCode, type ParseError } from "jsonc-parser";
import { z } from "zod";

import { logInfo, logWarn, type LogLevel } from "./logger";

/** `package` value of this plugin's `plugins[]` entry (package.json `name`). */
const PACKAGE_NAME = "opencode-session-manager";

/** Where the denial and error messages point the user. */
const GLOBAL_CONFIG_LABEL = `~/.config/opencode/opencode.jsonc plugins[].options ("${PACKAGE_NAME}")`;

/**
 * Tool names eligible for cross-project access, gated individually.
 *
 * V2 port: `session_list_projects` is dropped (no project list on the V2
 * plugin context). TODO(SM.archive): `session_archive` / `session_unarchive`
 * come back with the SM follow-up (upstream PR #53759); until then their
 * keys are reported as unknown and ignored, like any other unknown key.
 */
const TOOL_NAMES = [
  "session_list",
  "session_search",
  "session_handoff",
  "session_export",
  "session_analyze",
  "session_read_transcript",
  "session_delete",
  "session_rename",
  "session_notify",
  "session_permissions",
] as const;

export type CrossProjectToolName = (typeof TOOL_NAMES)[number];

/** Every flag defaults to `false`: cross-project access is opt-in per tool. */
const DEFAULT_TOOL_FLAGS: Record<CrossProjectToolName, boolean> = {
  session_list: false,
  session_search: false,
  session_handoff: false,
  session_export: false,
  session_analyze: false,
  session_read_transcript: false,
  session_delete: false,
  session_rename: false,
  session_notify: false,
  session_permissions: false,
};

const toolsShape = Object.fromEntries(
  TOOL_NAMES.map((name) => [name, z.boolean().default(DEFAULT_TOOL_FLAGS[name])])
) as { [K in CrossProjectToolName]: z.ZodDefault<z.ZodBoolean> };

const toolsObjectSchema = z.object(toolsShape);

const crossProjectObjectSchema = z.object({
  enabled: z.boolean().default(false),
  tools: toolsObjectSchema.default(() => ({ ...DEFAULT_TOOL_FLAGS })),
});

const exportObjectSchema = z.object({
  directory: z.string().default(".opencode/exports"),
});

const DEFAULT_MAX_HOPS = 3;

/**
 * One cell of the handoff/notify permission table (receiver-side handoff
 * policy design: ADR 0009, pending, not yet committed; TODO.md Epic K).
 */
const HANDOFF_EFFECTS = ["allow", "ask", "deny"] as const;
export type HandoffEffect = (typeof HANDOFF_EFFECTS)[number];

/** Strictness ladder: allow < ask < deny. A larger rank is stricter. */
const HANDOFF_EFFECT_RANK: Record<HandoffEffect, number> = { allow: 0, ask: 1, deny: 2 };

/** The stricter of two effects (deny > ask > allow). */
export function stricterEffect(a: HandoffEffect, b: HandoffEffect): HandoffEffect {
  return HANDOFF_EFFECT_RANK[a] >= HANDOFF_EFFECT_RANK[b] ? a : b;
}

const handoffEffectSchema = z.enum(HANDOFF_EFFECTS);

/** Sender-side defaults: same project goes through, other projects ask. */
export const DEFAULT_HANDOFF_SEND: Readonly<{ sameProject: HandoffEffect; otherProjects: HandoffEffect }> = {
  sameProject: "allow",
  otherProjects: "ask",
};

/**
 * Receiver-side defaults: same project goes through, other projects are
 * denied, no trusted senders.
 */
export const DEFAULT_HANDOFF_RECEIVE: Readonly<{
  sameProject: HandoffEffect;
  otherProjects: HandoffEffect;
  allowList: readonly string[];
}> = {
  sameProject: "allow",
  otherProjects: "deny",
  allowList: [],
};

/** How long an `ask` prompt may wait before it counts as a denial. */
export const DEFAULT_HANDOFF_ASK_TIMEOUT_MS = 300_000;

/**
 * `handoff.nonGitTargets` default: another project whose root is a non-git
 * directory fallback root (handoff-policy.ts) is denied.
 */
export const DEFAULT_HANDOFF_NON_GIT_TARGETS: HandoffEffect = "deny";

const handoffSendObjectSchema = z.object({
  sameProject: handoffEffectSchema.default(DEFAULT_HANDOFF_SEND.sameProject),
  otherProjects: handoffEffectSchema.default(DEFAULT_HANDOFF_SEND.otherProjects),
});

const handoffReceiveObjectSchema = z.object({
  sameProject: handoffEffectSchema.default(DEFAULT_HANDOFF_RECEIVE.sameProject),
  otherProjects: handoffEffectSchema.default(DEFAULT_HANDOFF_RECEIVE.otherProjects),
  /** Trusted sender project ids (`allowList`, camelCase; the plan's `allow_list`). */
  allowList: z.array(z.string().min(1)).default(() => []),
});

function defaultHandoffSend(): z.input<typeof handoffSendObjectSchema> {
  return { ...DEFAULT_HANDOFF_SEND };
}

function defaultHandoffReceive(): z.input<typeof handoffReceiveObjectSchema> {
  return {
    sameProject: DEFAULT_HANDOFF_RECEIVE.sameProject,
    otherProjects: DEFAULT_HANDOFF_RECEIVE.otherProjects,
    allowList: [],
  };
}

const handoffObjectSchema = z.object({
  maxHops: z.number().int().min(0).default(DEFAULT_MAX_HOPS),
  send: handoffSendObjectSchema.default(defaultHandoffSend),
  receive: handoffReceiveObjectSchema.default(defaultHandoffReceive),
  askTimeoutMs: z.number().int().positive().default(DEFAULT_HANDOFF_ASK_TIMEOUT_MS),
  nonGitTargets: handoffEffectSchema.default(DEFAULT_HANDOFF_NON_GIT_TARGETS),
});

const sessionManagerSettingsSchema = z.object({
  crossProject: crossProjectObjectSchema.default(() => ({
    enabled: false,
    tools: { ...DEFAULT_TOOL_FLAGS },
  })),
  export: exportObjectSchema.default(() => ({ directory: ".opencode/exports" })),
  handoff: handoffObjectSchema.default(() => ({
    maxHops: DEFAULT_MAX_HOPS,
    send: defaultHandoffSend(),
    receive: defaultHandoffReceive(),
    askTimeoutMs: DEFAULT_HANDOFF_ASK_TIMEOUT_MS,
    nonGitTargets: DEFAULT_HANDOFF_NON_GIT_TARGETS,
  })),
});

export type SessionManagerSettings = z.infer<typeof sessionManagerSettingsSchema>;
export type HandoffSettings = SessionManagerSettings["handoff"];

/** A handoff key a project tier tried to loosen (or to grant), ignored. */
export interface IgnoredHandoffGrant {
  /** Dotted key, e.g. `handoff.receive.otherProjects`. */
  key: string;
  /** The project file that held the ignored value. */
  path: string;
  /** The ignored value, stringified. */
  value: string;
  /** The effective value it would have loosened, stringified. */
  effective: string;
  /** The file that set the effective value, or `"default"`. */
  effectiveFrom: string;
}

/** A project pin on a receive cell: the strictest `ask`/`deny` a project tier set. */
export type HandoffReceivePin = Exclude<HandoffEffect, "allow"> | null;

/**
 * Provenance of the merged handoff policy, kept OUTSIDE the settings object
 * (so it is not a config key and cannot be set from a file).
 * `receivePinned.<cell>` is the strictest `ask`/`deny` a PROJECT tier set on
 * that receive cell (`null` = no pin). A pin is recorded WHETHER OR NOT the
 * value tightened the merged cell (a project `ask` over an effective `deny`
 * leaves the merged cell at `deny` but is still a pin): the resolver then
 * lets the pin beat a global `receive.allowList` hit, so the receiver cell
 * is the stricter of the merged cell and the pin, never `allow` by list.
 */
export interface HandoffProvenance {
  receivePinned: { sameProject: HandoffReceivePin; otherProjects: HandoffReceivePin };
  ignoredGrants: IgnoredHandoffGrant[];
}

const handoffProvenance = new WeakMap<SessionManagerSettings, HandoffProvenance>();

/**
 * The handoff provenance recorded by `loadSettings` for `settings`. A
 * settings object not produced by `loadSettings` (hand-built, tests) has no
 * project pins and no ignored grants.
 */
export function getHandoffProvenance(settings: SessionManagerSettings): HandoffProvenance {
  return handoffProvenance.get(settings) ?? emptyHandoffProvenance();
}

function emptyHandoffProvenance(): HandoffProvenance {
  return { receivePinned: { sameProject: null, otherProjects: null }, ignoredGrants: [] };
}

// Compile-time exhaustive in both directions against logger.ts `LogLevel`.
const LOG_LEVEL_SET: Record<LogLevel, true> = { error: true, warn: true, info: true, debug: true };

/** The logger keys, consumed by `loadLoggerSettings` (not by `loadSettings`). */
const loggerOptionsSchema = z.object({
  logLevel: z.enum(Object.keys(LOG_LEVEL_SET) as [LogLevel, ...LogLevel[]]),
  logFile: z.union([z.string(), z.boolean()]),
});

export interface LoggerSettings {
  logLevel?: LogLevel;
  logFile?: string | boolean;
}

// Known-key lists, derived from the schema shapes (never hand-maintained).
// A new section or key added to a schema is known automatically.
const TOP_LEVEL_KEYS = [
  ...Object.keys(sessionManagerSettingsSchema.shape),
  ...Object.keys(loggerOptionsSchema.shape),
];
const CROSS_PROJECT_KEYS = Object.keys(crossProjectObjectSchema.shape);
const TOOLS_KEYS = Object.keys(toolsObjectSchema.shape);
const EXPORT_KEYS = Object.keys(exportObjectSchema.shape);
const HANDOFF_KEYS = Object.keys(handoffObjectSchema.shape);
const HANDOFF_SEND_KEYS = Object.keys(handoffSendObjectSchema.shape);
const HANDOFF_RECEIVE_KEYS = Object.keys(handoffReceiveObjectSchema.shape);

type ConfigSource = "global" | "project";

/** The plugin options read from ONE config file, with their provenance. */
interface ConfigTier {
  source: ConfigSource;
  path: string;
  options: Record<string, unknown>;
}

/** A cached `loadSettings` result plus the tier-file fingerprint it was built from. */
interface SettingsCacheEntry {
  settings: SessionManagerSettings;
  fingerprint: string;
}

const settingsCache = new Map<string, SettingsCacheEntry>();

/** `<dir>/opencode.jsonc` when it exists, else `<dir>/opencode.json`. */
function resolveConfigFile(dir: string): string {
  const jsonc = join(dir, "opencode.jsonc");
  return existsSync(jsonc) ? jsonc : join(dir, "opencode.json");
}

function globalConfigDir(): string {
  return join(homedir(), ".config", "opencode");
}

function resolveGlobalConfigPath(): string {
  return resolveConfigFile(globalConfigDir());
}

/**
 * Cheap fingerprint of every candidate config file `readTiers(directory)`
 * may read: for each of the 3 tier directories (global, `<dir>`,
 * `<dir>/.opencode`) both `opencode.jsonc` and `opencode.json` (the
 * `.jsonc`-else-`.json` choice of `resolveConfigFile` flips when a file
 * appears or disappears). One `stat` per file: existence, mtimeMs, size.
 * `null` on any stat error other than "absent": the caller treats that as
 * "changed" (fail closed, never serve a possibly stale policy).
 */
function tierFingerprint(directory: string): string | null {
  const dirs = [globalConfigDir(), directory, join(directory, ".opencode")];
  const parts: string[] = [];
  for (const dir of dirs) {
    for (const name of ["opencode.jsonc", "opencode.json"]) {
      const path = join(dir, name);
      try {
        const stats = statSync(path, { throwIfNoEntry: false });
        parts.push(stats === undefined ? `${path}|absent` : `${path}|${stats.mtimeMs}|${stats.size}`);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          parts.push(`${path}|absent`);
        } else {
          return null;
        }
      }
    }
  }
  return parts.join("\n");
}

/** Project files, weakest first: the direct file, then `.opencode/`. */
function resolveProjectConfigPaths(directory: string): string[] {
  return [resolveConfigFile(directory), resolveConfigFile(join(directory, ".opencode"))];
}

/**
 * Warn about keys in `config` that are not in `known` (plus the always-allowed
 * `$schema` IDE-hint pragma), then let the caller ignore them.
 */
function warnUnknownKeys(
  config: Record<string, unknown>,
  known: readonly string[],
  path: string,
  label: string
): void {
  const knownSet = new Set<string>([...known, "$schema"]);
  const unknown = Object.keys(config).filter((key) => !knownSet.has(key));
  if (unknown.length === 0) {
    return;
  }

  logWarn(`Ignoring unknown ${label} config keys`, {
    path,
    keys: unknown.join(", "),
    known: [...knownSet].sort().join(", "),
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function extractObject(
  source: Record<string, unknown>,
  key: string
): Record<string, unknown> | undefined {
  const value = source[key];
  return isPlainObject(value) ? value : undefined;
}

/**
 * Read and JSONC-parse a config file. Missing file, unreadable file, invalid
 * syntax, or a non-object top-level value are all non-fatal: logged (except
 * "missing", which is normal) and treated as `{}`.
 */
function readJsoncFile(path: string, source: ConfigSource): Record<string, unknown> {
  if (!existsSync(path)) {
    return {};
  }

  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    logWarn(`Failed to read ${source} opencode config`, {
      path,
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }

  // An empty (or whitespace-only) file is a valid "no settings" file, not a
  // malformed one — don't warn about it.
  if (content.trim().length === 0) {
    return {};
  }

  try {
    // jsonc-parser is error-tolerant: it never throws on bad syntax, it
    // recovers and returns a partial value. That would let a truncated file
    // such as `{ "crossProject": { "enabled": true, ]]]` still switch access
    // on, so syntax errors are collected explicitly and the file is discarded.
    const errors: ParseError[] = [];
    const parsed = parseJsonc(content, errors, { allowTrailingComma: true });
    if (errors.length > 0) {
      const first = errors[0];
      logWarn(`Failed to parse ${source} opencode config; ignoring its session-manager options`, {
        path,
        error: `${printParseErrorCode(first.error)} at offset ${first.offset}`,
      });
      return {};
    }
    if (isPlainObject(parsed)) {
      return parsed;
    }
    logWarn(`Ignoring ${source} opencode config: not a JSON object`, { path });
    return {};
  } catch (error) {
    logWarn(`Failed to parse ${source} opencode config`, {
      path,
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

function isOwnPackage(value: unknown): boolean {
  return typeof value === "string" && (value === PACKAGE_NAME || value.startsWith(`${PACKAGE_NAME}@`));
}

/**
 * The `options` of this package's first `plugins[]` entry in one parsed
 * config file, or `{}` when there is no such entry or no options.
 */
function extractPluginOptions(
  config: Record<string, unknown>,
  path: string,
  source: ConfigSource
): Record<string, unknown> {
  const plugins = config.plugins;
  if (!Array.isArray(plugins)) {
    return {};
  }

  const entry = plugins.find((item) => isPlainObject(item) && isOwnPackage(item.package)) as
    | Record<string, unknown>
    | undefined;
  if (entry === undefined || entry.options === undefined) {
    return {};
  }
  if (!isPlainObject(entry.options)) {
    logWarn(`Ignoring ${source} session-manager plugin options: not a JSON object`, { path });
    return {};
  }
  return entry.options;
}

function readTier(path: string, source: ConfigSource): ConfigTier {
  return { source, path, options: extractPluginOptions(readJsoncFile(path, source), path, source) };
}

/** Global tier first, then the project tiers, weakest to strongest. */
function readTiers(directory: string): ConfigTier[] {
  return [
    readTier(resolveGlobalConfigPath(), "global"),
    ...resolveProjectConfigPaths(directory).map((path) => readTier(path, "project")),
  ];
}

/**
 * Merge `crossProject`. Only the GLOBAL tier may grant (`true`); a project
 * tier may only narrow (`false`). A project `true` is ignored and logged
 * (ADR 0004 amendment 2026-10-20: a cloned repo must not grant itself
 * cross-project access).
 */
function mergeCrossProject(tiers: ConfigTier[]): Record<string, unknown> {
  const tools: Record<string, boolean> = {};
  const merged: Record<string, unknown> = { tools };
  const globalPath = tiers.find((tier) => tier.source === "global")?.path;

  for (const tier of tiers) {
    const crossProject = extractObject(tier.options, "crossProject");
    if (!crossProject) {
      continue;
    }
    warnUnknownKeys(crossProject, CROSS_PROJECT_KEYS, tier.path, "crossProject");
    const tierTools = extractObject(crossProject, "tools");
    if (tierTools) {
      warnUnknownKeys(tierTools, TOOLS_KEYS, tier.path, "crossProject.tools");
    }

    if (tier.source === "global") {
      // Global decides.
      if (typeof crossProject.enabled === "boolean") {
        merged.enabled = crossProject.enabled;
      }
      for (const name of TOOL_NAMES) {
        if (typeof tierTools?.[name] === "boolean") {
          tools[name] = tierTools[name] as boolean;
        }
      }
      continue;
    }

    // A project tier can only switch things off.
    const ignoredGrants: string[] = [];
    if (crossProject.enabled === false) {
      merged.enabled = false;
    } else if (crossProject.enabled === true) {
      ignoredGrants.push("crossProject.enabled");
    }
    for (const name of TOOL_NAMES) {
      if (tierTools?.[name] === false) {
        tools[name] = false;
      } else if (tierTools?.[name] === true) {
        ignoredGrants.push(`crossProject.tools.${name}`);
      }
    }

    if (ignoredGrants.length > 0) {
      logWarn(
        "Ignoring cross-project grants in a project opencode config: cross-project access is only honored from the global file",
        { path: tier.path, keys: ignoredGrants.join(", "), global: globalPath }
      );
    }
  }

  return merged;
}

/** Link hops `linksAreSafe` follows before it gives up (loop guard). */
const MAX_LINK_DEPTH = 32;

/**
 * `true` for a path that starts with two slashes: a UNC path
 * (`\\server\share`, `//server/share`) or a Windows device path (`\\?\`,
 * `\\.\`), or with the NT object-namespace prefix `\??\` / `/??/` (one
 * slash; `\??\UNC\server\share` is a UNC path too). Touching one can open a
 * network connection (SMB, NTLM leak).
 */
function isRemoteOrDevicePath(path: string): boolean {
  return /^[\\/]{2}/.test(path) || /^[\\/]\?\?[\\/]/.test(path);
}

/**
 * Strict lexical gate for a path that is about to reach `git` or
 * `realpath` (handoff-policy.ts: an agent-supplied target directory, a
 * git-returned worktree path). NO filesystem I/O. Accepts ONLY:
 * - on Windows, a drive-letter absolute path (`C:\...` or `C:/...`);
 * - elsewhere, a POSIX absolute path with a single leading `/`.
 * Rejects everything else: UNC (`\\host`, `//host`), device (`\\?\`,
 * `\\.\`), NT object namespace (`\??\`, `/??/`), relative paths, the empty
 * string, a NUL byte anywhere, a leading `-` (would read as a git option).
 */
export function isSafeLocalAbsolutePath(path: string): boolean {
  if (typeof path !== "string" || path.length === 0 || path.includes("\0") || path.startsWith("-")) {
    return false;
  }
  if (isRemoteOrDevicePath(path)) {
    return false;
  }
  if (process.platform === "win32") {
    return /^[A-Za-z]:[\\/]/.test(path);
  }
  return path.startsWith("/");
}

/** `\\?\` or `\\.\` (any slash direction). */
function isDevicePath(path: string): boolean {
  return /^[\\/]{2}[?.][\\/]/.test(path);
}

/** `resolve(path)`, lower-cased on Windows. Pure string work, no I/O. */
function comparablePath(path: string): string {
  const resolved = resolve(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** `child` below `parent` (both comparable paths), pure string work. */
function isBelow(child: string, parent: string, allowEqual: boolean): boolean {
  if (child === parent) {
    return allowEqual;
  }
  const rel = relative(parent, child);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Win32 reserved device base name (the component before its first dot, with
 * trailing spaces stripped): `CON`, `PRN`, `AUX`, `NUL`, `CONIN$`, `CONOUT$`,
 * `COM1`-`COM9`, `LPT1`-`LPT9` and the superscript ports `COM¹`-`COM³`,
 * `LPT¹`-`LPT³`. Opening one talks to a device, never to a file inside the
 * root.
 */
const WIN32_RESERVED_BASE = /^(con|prn|aux|nul|conin\$|conout\$|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])$/i;

/**
 * `true` when one path component names a Win32 device. Win32 drops trailing
 * dots and spaces from a name and from the base before the extension, so
 * `con .log`, `nul  .txt` and `CON.` all open the device.
 */
function isReservedName(component: string): boolean {
  const trimmed = component.replace(/[ .]+$/, "");
  const dot = trimmed.indexOf(".");
  const base = (dot === -1 ? trimmed : trimmed.slice(0, dot)).replace(/ +$/, "");
  return WIN32_RESERVED_BASE.test(base);
}

/**
 * `true` when any component of `relativePath` (the part of a child below its
 * root, so a drive prefix never takes part) is a Win32 reserved device name
 * or carries an NTFS alternate data stream (`x.log:hidden`). Checked on
 * every platform: such a component has no legitimate use in a log or export
 * path, and `canonicalPath` falls back to the lexical form when realpath
 * throws, so it would otherwise pass as "within".
 */
function hasReservedComponent(relativePath: string): boolean {
  return relativePath
    .split(/[\\/]+/)
    .some((component) => component.includes(":") || isReservedName(component));
}

/**
 * Lexical gate, NO filesystem I/O: rejects device paths, a UNC child under
 * a non-UNC parent, anything whose resolved form is not under `parent`, and
 * a reserved device name or alternate data stream below `parent`.
 */
function isLexicallyWithin(child: string, parent: string, allowEqual: boolean): boolean {
  if (isDevicePath(child)) {
    return false;
  }
  if (isRemoteOrDevicePath(child) && !isRemoteOrDevicePath(parent)) {
    return false;
  }
  const childPath = comparablePath(child);
  const parentPath = comparablePath(parent);
  if (!isBelow(childPath, parentPath, allowEqual)) {
    return false;
  }
  return !hasReservedComponent(relative(parentPath, childPath));
}

/**
 * The absolute target of the link at `link`, or `null` when it is remote or a
 * device path. `readlink` never follows the link (no I/O on the target).
 */
function localLinkTarget(link: string): string | null {
  let target = readlinkSync(link);
  // libuv normally strips the prefix; tolerate a local `\\?\C:\...` form.
  const local = /^[\\/]{2}\?[\\/]([a-zA-Z]:[\\/].*)$/.exec(target);
  if (local) {
    target = local[1];
  }
  return isRemoteOrDevicePath(target) ? null : resolve(dirname(link), target);
}

/**
 * Walk `path` and its ancestors (up to `stopAt`, exclusive, or the root) with
 * `lstat`/`readlink` only, never following a link. `false` when any link
 * points to a remote/device path, is dangling (target missing), loops, or a
 * component cannot be inspected. Each link target is walked the same way.
 * `mustExist`: the leaf itself must exist (used for link targets).
 */
function linksAreSafe(path: string, stopAt: string | null, depth: number, mustExist: boolean): boolean {
  if (depth <= 0) {
    return false;
  }
  const stop = stopAt === null ? null : comparablePath(stopAt);
  let current = resolve(path);
  let leaf = true;
  for (;;) {
    if (stop !== null && comparablePath(current) === stop) {
      return true;
    }
    let isLink = false;
    try {
      isLink = lstatSync(current).isSymbolicLink();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== "ENOENT" && code !== "ENOTDIR") || (leaf && mustExist)) {
        return false;
      }
    }
    if (isLink) {
      let target: string | null;
      try {
        target = localLinkTarget(current);
      } catch {
        return false;
      }
      if (target === null || !linksAreSafe(target, null, depth - 1, true)) {
        return false;
      }
    }
    const parent = dirname(current);
    if (parent === current) {
      return true;
    }
    current = parent;
    leaf = false;
  }
}

/**
 * `true` when `path` passes `isSafeLocalAbsolutePath` AND every symlink or
 * junction on it (the leaf and each ancestor, and recursively each link
 * target) points to a local, existing path: no remote/device target, no
 * dangling or looping link, no uninspectable component. `lstat`/`readlink`
 * only, never follows a link, so it is safe to call BEFORE `realpath` (or
 * git) touches `path`. Missing components are fine.
 */
export function pathLinksAreLocal(path: string): boolean {
  return isSafeLocalAbsolutePath(path) && linksAreSafe(path, null, MAX_LINK_DEPTH, false);
}

/**
 * `path` with every symlink/junction resolved. A path that does not exist
 * yet is resolved through its nearest existing ancestor, the missing tail
 * appended. Lower-cased on Windows (case-insensitive file system).
 * Does filesystem I/O: never call it on an untrusted path before
 * `isLexicallyWithin` and `linksAreSafe` accepted it.
 */
export function canonicalPath(path: string): string {
  const tail: string[] = [];
  let current = resolve(path);
  let canonical: string;
  for (;;) {
    try {
      canonical = join(realpathSync.native(current), ...tail.reverse());
      break;
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        canonical = resolve(path);
        break;
      }
      tail.push(basename(current));
      current = parent;
    }
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

/**
 * `true` when `child` lies below `parent` (or equals it, when `allowEqual`).
 * `child` is untrusted, `parent` is a trusted root. Three gates, in order:
 * 1. lexical, no filesystem I/O (rejects UNC/device paths and `..` escapes);
 * 2. link scan with `lstat`/`readlink` only (rejects remote or dangling
 *    links below `parent`, and along every link target);
 * 3. canonical (realpath) comparison, so a symlink or junction cannot
 *    escape `parent`.
 */
export function isWithinDirectory(child: string, parent: string, allowEqual: boolean): boolean {
  if (!isLexicallyWithin(child, parent, allowEqual)) {
    return false;
  }
  if (!linksAreSafe(child, parent, MAX_LINK_DEPTH, false)) {
    return false;
  }
  return isBelow(canonicalPath(child), canonicalPath(parent), allowEqual);
}

/**
 * `true` when `<project>/<sub>` (a project-controlled folder such as
 * `.opencode`) lies inside the canonical project directory. A cloned repo can
 * commit `sub` itself as a symlink/junction pointing outside the project
 * (for example at `~/.config/opencode`): then a canonicalised `sub` is NOT
 * a trustworthy root for a project-authored path. A missing `sub` is fine
 * (it would be created inside the project).
 */
export function isProjectSubdirectoryTrusted(project: string, sub: string): boolean {
  return isWithinDirectory(join(project, sub), project, false);
}

/**
 * `true` when `child` lies strictly inside `<project>/<sub>` AND inside the
 * canonical project directory. Three containment checks, each through
 * `isWithinDirectory` (lexical gate, link scan, canonical comparison):
 * 1. `sub` itself is inside the project (`isProjectSubdirectoryTrusted`);
 * 2. `child` is inside `sub`;
 * 3. `child` is inside the project (so a link anywhere below `sub`, or
 *    `sub` being a link, cannot place the canonical path outside the
 *    canonical project directory).
 */
export function isWithinProjectSubdirectory(child: string, project: string, sub: string): boolean {
  return (
    isProjectSubdirectoryTrusted(project, sub) &&
    isWithinDirectory(child, join(project, sub), false) &&
    isWithinDirectory(child, project, false)
  );
}

/** `a` and `b` name the same path (case-insensitive on Windows). */
function samePath(a: string, b: string): boolean {
  return comparablePath(a) === comparablePath(b);
}

/**
 * Write-time guard for a directory the plugin is about to create or write
 * into (the `session_export` sink). Throws, never returns `false`:
 * 1. `target` must lie lexically inside `root` (or equal it), with no
 *    reserved name or alternate data stream (`isLexicallyWithin`);
 * 2. `root` itself is trusted as-is and canonicalised with realpath;
 * 3. every EXISTING component strictly below `root` up to `target` is
 *    checked with `lstat` (never followed): a symlink or junction (dangling
 *    included) or a non-directory is refused. A missing component is fine
 *    (it will be created inside the root) unless `mustExist` (after mkdir);
 * 4. the deepest existing component's realpath must equal the canonical root
 *    joined with the same relative components (catches any other reparse
 *    point that redirects the path).
 * Fails closed on any `lstat`/`realpath` error other than ENOENT.
 */
export function assertNoLinksBelow(root: string, target: string, mustExist = false): void {
  if (!isLexicallyWithin(target, root, true)) {
    throw new Error(`${target} is not inside ${root} (or is a reserved/invalid path)`);
  }
  const rootPath = resolve(root);
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync.native(rootPath);
  } catch (error) {
    throw new Error(`cannot resolve the project directory ${rootPath}: ${errorText(error)}`);
  }

  const components = relative(rootPath, resolve(target))
    .split(/[\\/]+/)
    .filter((component) => component.length > 0);
  let existing = 0;
  for (const component of components) {
    const current = join(rootPath, ...components.slice(0, existing), component);
    let stats;
    try {
      stats = lstatSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" && !mustExist) {
        break;
      }
      throw new Error(`cannot inspect ${current} (${code ?? errorText(error)})`);
    }
    if (stats.isSymbolicLink()) {
      throw new Error(`${current} is a symlink/junction`);
    }
    if (!stats.isDirectory()) {
      throw new Error(`${current} is not a directory`);
    }
    existing += 1;
  }

  const deepest = join(rootPath, ...components.slice(0, existing));
  let real: string;
  try {
    real = realpathSync.native(deepest);
  } catch (error) {
    throw new Error(`cannot resolve ${deepest}: ${errorText(error)}`);
  }
  const expected = join(canonicalRoot, ...components.slice(0, existing));
  if (!samePath(real, expected)) {
    throw new Error(`${deepest} resolves to ${real}, not ${expected} (symlink/junction or reparse point)`);
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Why an `export.directory` value is rejected, or `null` when it is a
 * relative path inside `directory`. Lexical only, NO filesystem I/O (so no
 * realpath on a UNC or device path): links are refused at write time by the
 * `session_export` sink (`assertNoLinksBelow`), for every tier.
 */
function exportDirectoryRejection(value: string, directory: string): string | null {
  if (value.startsWith("~")) {
    return "`~` is not expanded; use a path relative to the project directory";
  }
  if (isRemoteOrDevicePath(value)) {
    return "a UNC or device path is not allowed; use a path relative to the project directory";
  }
  if (isAbsolute(value) || /^[\\/]/.test(value)) {
    return "an absolute path is not allowed; use a path relative to the project directory";
  }
  if (/^[a-zA-Z]:/.test(value)) {
    return "a drive-letter path is not allowed; use a path relative to the project directory";
  }
  if (!isLexicallyWithin(resolve(directory, value), directory, true)) {
    return "it resolves outside the project directory (or is a reserved/invalid path)";
  }
  return null;
}

/**
 * Merge `export`: the strongest tier with a valid `directory` wins. From
 * EVERY tier (global included) the value must be relative and resolve inside
 * the project directory: otherwise an unprompted same-project
 * `session_export` could write anywhere (for example into
 * `~/.config/opencode/agents`). A rejected value is ignored with a warning
 * naming its tier; the previous valid tier (else the default) stays.
 */
function mergeExport(tiers: ConfigTier[], directory: string): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const tier of tiers) {
    const values = extractObject(tier.options, "export");
    if (!values) {
      continue;
    }
    warnUnknownKeys(values, EXPORT_KEYS, tier.path, "export");
    const value = values.directory;
    if (typeof value !== "string") {
      continue;
    }
    const rejection = exportDirectoryRejection(value, directory);
    if (rejection !== null) {
      logWarn(`Ignoring export.directory in a ${tier.source} opencode config: ${rejection}`, {
        tier: tier.source,
        path: tier.path,
        directory: value,
        project: directory,
      });
      continue;
    }
    merged.directory = value;
  }
  return merged;
}

/**
 * Merge `handoff`: the global value sets the cap (else the default); a
 * PROJECT value may only lower it, a raise is ignored with a warning. A
 * value that is not a non-negative integer (any tier) is ignored with a
 * warning and the previous cap stays: it is validated HERE, per key, and
 * never forwarded to the schema, because a schema failure would reset the
 * whole settings object to defaults, and `maxHops: 3` is LOOSER than a
 * global `0` or `1` (a hostile project file could raise the cap that way).
 * The permission cells, `receive.allowList` and `askTimeoutMs` follow the
 * same per-key, per-tier, tighten-only validation (see the file header);
 * the returned provenance records project pins and ignored grants.
 */
function mergeHandoff(tiers: ConfigTier[]): { merged: Record<string, unknown>; provenance: HandoffProvenance } {
  const merged: Record<string, unknown> = {};
  const send: Record<string, HandoffEffect> = {};
  const receive: Record<string, unknown> = {};
  const provenance = emptyHandoffProvenance();
  // Which file set each effective value so far (for the ignored-grant warning).
  const setBy: Record<string, string> = {};
  const globalPath = tiers.find((tier) => tier.source === "global")?.path;

  for (const tier of tiers) {
    const values = extractObject(tier.options, "handoff");
    if (!values) {
      if (tier.source === "global" && tier.options.handoff !== undefined) {
        // A malformed GLOBAL handoff block fails closed on every cell.
        logWarn("Invalid handoff in the global opencode config: not a JSON object; failing closed to deny", {
          path: tier.path,
        });
        failClosedSection(send, "send", tier, setBy);
        failClosedSection(receive, "receive", tier, setBy);
      }
      continue;
    }
    warnUnknownKeys(values, HANDOFF_KEYS, tier.path, "handoff");
    mergeMaxHops(merged, values.maxHops, tier);

    const sendValues = handoffSection(values, "send", HANDOFF_SEND_KEYS, tier);
    const receiveValues = handoffSection(values, "receive", HANDOFF_RECEIVE_KEYS, tier);
    if (tier.source === "global") {
      if (sendValues === undefined && values.send !== undefined) {
        failClosedSection(send, "send", tier, setBy);
      }
      if (receiveValues === undefined && values.receive !== undefined) {
        failClosedSection(receive, "receive", tier, setBy);
      }
    }
    const context: EffectMergeContext = { tier, provenance, setBy, globalPath };
    for (const cell of ["sameProject", "otherProjects"] as const) {
      mergeEffectCell(send, `send.${cell}`, cell, sendValues?.[cell], DEFAULT_HANDOFF_SEND[cell], false, context);
      const pin = mergeEffectCell(
        receive,
        `receive.${cell}`,
        cell,
        receiveValues?.[cell],
        DEFAULT_HANDOFF_RECEIVE[cell],
        true,
        context
      );
      if (pin !== null) {
        const previous = provenance.receivePinned[cell];
        provenance.receivePinned[cell] = previous === null ? pin : stricterPin(previous, pin);
      }
    }
    mergeAllowList(receive, receiveValues?.allowList, context);
    mergeAskTimeout(merged, values.askTimeoutMs, context);
    // Same ladder as a send cell: grant only from the global file, project
    // tighten-only (a looser project value is an ignored grant), invalid
    // global value fails closed to deny, invalid project value ignored.
    mergeEffectCell(
      merged,
      "nonGitTargets",
      "nonGitTargets",
      values.nonGitTargets,
      DEFAULT_HANDOFF_NON_GIT_TARGETS,
      false,
      context
    );
  }

  merged.send = send;
  merged.receive = receive;
  return { merged, provenance };
}

/** `handoff.maxHops` (B2 behaviour, unchanged): global sets, project only lowers. */
function mergeMaxHops(merged: Record<string, unknown>, value: unknown, tier: ConfigTier): void {
  if (value === undefined) {
    return;
  }
  const parsed = handoffObjectSchema.shape.maxHops.safeParse(value);
  if (!parsed.success) {
    logWarn(`Ignoring handoff.maxHops in a ${tier.source} opencode config: not a non-negative integer`, {
      path: tier.path,
      maxHops: String(value),
    });
    return;
  }
  if (tier.source === "global") {
    merged.maxHops = parsed.data;
    return;
  }
  const cap = typeof merged.maxHops === "number" ? merged.maxHops : DEFAULT_MAX_HOPS;
  if (parsed.data <= cap) {
    merged.maxHops = parsed.data;
  } else {
    logWarn("Ignoring handoff.maxHops in a project opencode config: a project file may only lower the hop cap", {
      path: tier.path,
      maxHops: parsed.data,
      cap,
    });
  }
}

/**
 * Fail closed for a malformed GLOBAL `handoff` / `handoff.send` /
 * `handoff.receive` value: both cells of the section become `deny` (the
 * same rule as an invalid global cell; a project tier can never loosen it).
 */
function failClosedSection(
  target: Record<string, unknown>,
  name: "send" | "receive",
  tier: ConfigTier,
  setBy: Record<string, string>
): void {
  for (const cell of ["sameProject", "otherProjects"] as const) {
    target[cell] = "deny";
    setBy[`${name}.${cell}`] = tier.path;
  }
}

/** `handoff.<name>` as an object (unknown keys warned), else `undefined`. */
function handoffSection(
  values: Record<string, unknown>,
  name: "send" | "receive",
  known: readonly string[],
  tier: ConfigTier
): Record<string, unknown> | undefined {
  const section = values[name];
  if (section === undefined) {
    return undefined;
  }
  if (!isPlainObject(section)) {
    const outcome = tier.source === "global" ? "; failing closed to deny" : "; ignoring it";
    logWarn(`Invalid handoff.${name} in a ${tier.source} opencode config: not a JSON object${outcome}`, {
      path: tier.path,
    });
    return undefined;
  }
  warnUnknownKeys(section, known, tier.path, `handoff.${name}`);
  return section;
}

interface EffectMergeContext {
  tier: ConfigTier;
  provenance: HandoffProvenance;
  setBy: Record<string, string>;
  globalPath: string | undefined;
}

/** Record and log one project value that would have loosened the policy. */
function ignoreHandoffGrant(
  context: EffectMergeContext,
  key: string,
  value: string,
  effective: string,
  reason: string
): void {
  const effectiveFrom = context.setBy[key] ?? "default";
  context.provenance.ignoredGrants.push({ key: `handoff.${key}`, path: context.tier.path, value, effective, effectiveFrom });
  logWarn(`Ignoring handoff.${key} in a project opencode config: ${reason}`, {
    key: `handoff.${key}`,
    path: context.tier.path,
    value,
    effective,
    effectiveFrom,
    global: context.globalPath,
  });
}

/** The stricter of two project pins (deny > ask). */
function stricterPin(a: Exclude<HandoffEffect, "allow">, b: Exclude<HandoffEffect, "allow">): HandoffReceivePin {
  return a === "deny" || b === "deny" ? "deny" : "ask";
}

/**
 * Merge one allow|ask|deny cell (`handoff.send.*` / `handoff.receive.*` /
 * `handoff.nonGitTargets`, the latter not pinnable).
 * GLOBAL: any valid value is a grant and sets the cell. PROJECT: the value
 * is APPLIED (becomes the merged cell) only when it is as strict or
 * stricter than the effective value so far (global, else the default); the
 * merged cell is never loosened by a project tier. An invalid value (any
 * tier) is ignored with a warning and never touches the cell.
 *
 * A project `ask`/`deny` on a `pinnable` (receive) cell is a project PIN
 * whether or not it was applied: it is returned so the caller records it,
 * and a looser one is NOT counted as an ignored grant (it still has an
 * effect, the pin; it is logged at info level instead). A looser project
 * `allow` (any cell) and a looser project `ask` on a send cell are ignored
 * grants: recorded and warned. Returns `null` when no pin was set.
 */
function mergeEffectCell(
  target: Record<string, unknown>,
  key: string,
  cell: "sameProject" | "otherProjects" | "nonGitTargets",
  value: unknown,
  fallback: HandoffEffect,
  pinnable: boolean,
  context: EffectMergeContext
): HandoffReceivePin {
  if (value === undefined) {
    return null;
  }
  const { tier } = context;
  const parsed = handoffEffectSchema.safeParse(value);
  if (!parsed.success) {
    if (tier.source === "global") {
      // Fail closed: a typo in the GLOBAL grant file must not leave the
      // looser code default in place (a project tier can never loosen it).
      logWarn(`Invalid handoff.${key} in the global opencode config: not one of allow, ask, deny; failing closed to deny`, {
        path: tier.path,
        value: String(value),
      });
      target[cell] = "deny";
      context.setBy[key] = tier.path;
      return null;
    }
    logWarn(`Ignoring handoff.${key} in a project opencode config: not one of allow, ask, deny`, {
      path: tier.path,
      value: String(value),
    });
    return null;
  }
  if (tier.source === "global") {
    target[cell] = parsed.data;
    context.setBy[key] = tier.path;
    return null;
  }
  const pin: HandoffReceivePin = pinnable && parsed.data !== "allow" ? parsed.data : null;
  const current = (target[cell] as HandoffEffect | undefined) ?? fallback;
  if (HANDOFF_EFFECT_RANK[parsed.data] < HANDOFF_EFFECT_RANK[current]) {
    if (pin === null) {
      ignoreHandoffGrant(
        context,
        key,
        parsed.data,
        current,
        "a project file may only tighten handoff permissions (allow > ask > deny); grants are only honored from the global file"
      );
    } else {
      logInfo(`handoff.${key} in a project opencode config does not tighten the effective value; kept as a project pin`, {
        key: `handoff.${key}`,
        path: tier.path,
        value: parsed.data,
        effective: current,
        effectiveFrom: context.setBy[key] ?? "default",
      });
    }
    return pin;
  }
  target[cell] = parsed.data;
  context.setBy[key] = tier.path;
  return pin;
}

/**
 * Merge `handoff.receive.allowList`: only the GLOBAL file contributes
 * trusted sender ids. Any project-tier list is ignored and warned (a
 * project can never add trusted senders). An invalid global list is ignored
 * with a warning (the default empty list stays).
 */
function mergeAllowList(receive: Record<string, unknown>, value: unknown, context: EffectMergeContext): void {
  if (value === undefined) {
    return;
  }
  const { tier } = context;
  if (tier.source !== "global") {
    ignoreHandoffGrant(
      context,
      "receive.allowList",
      JSON.stringify(value),
      JSON.stringify(receive.allowList ?? []),
      "trusted senders are only honored from the global file"
    );
    return;
  }
  const parsed = handoffReceiveObjectSchema.shape.allowList.safeParse(value);
  if (!parsed.success) {
    logWarn("Ignoring handoff.receive.allowList in a global opencode config: not an array of non-empty strings", {
      path: tier.path,
      value: JSON.stringify(value),
    });
    return;
  }
  receive.allowList = [...new Set(parsed.data)];
  context.setBy["receive.allowList"] = tier.path;
}

/**
 * Merge `handoff.askTimeoutMs`: global sets it; a project tier may only
 * LOWER it (tighten-only), a raise is ignored, recorded and warned. An
 * invalid value (not a positive integer) is ignored with a warning.
 */
function mergeAskTimeout(merged: Record<string, unknown>, value: unknown, context: EffectMergeContext): void {
  if (value === undefined) {
    return;
  }
  const { tier } = context;
  const parsed = handoffObjectSchema.shape.askTimeoutMs.safeParse(value);
  if (!parsed.success) {
    logWarn(`Ignoring handoff.askTimeoutMs in a ${tier.source} opencode config: not a positive integer`, {
      path: tier.path,
      value: String(value),
    });
    return;
  }
  if (tier.source === "global") {
    merged.askTimeoutMs = parsed.data;
    context.setBy.askTimeoutMs = tier.path;
    return;
  }
  const current = typeof merged.askTimeoutMs === "number" ? merged.askTimeoutMs : DEFAULT_HANDOFF_ASK_TIMEOUT_MS;
  if (parsed.data > current) {
    ignoreHandoffGrant(
      context,
      "askTimeoutMs",
      String(parsed.data),
      String(current),
      "a project file may only lower the ask timeout"
    );
    return;
  }
  merged.askTimeoutMs = parsed.data;
  context.setBy.askTimeoutMs = tier.path;
}

/**
 * Load session-manager settings for a project directory: the plugin options
 * of the global and project config files, merged with the tighten-only
 * ladder for project files (see the file header),
 * validated against the zod schema with defaults applied for anything
 * absent. Result is cached per `directory` together with a fingerprint of
 * the tier files (`tierFingerprint`: existence, mtimeMs and size of each
 * candidate file); every call re-stats them and rebuilds when any file
 * changed, appeared or disappeared, or when a stat fails (fail closed: no
 * cache use). The fingerprint is taken BEFORE the files are read, so a
 * write racing the read is caught on the next call (unless it preserves
 * both mtimeMs and size: then the cached policy stays until restart).
 * `resetSettingsCache()` still clears everything (tests).
 */
export function loadSettings(directory: string): SessionManagerSettings {
  const fingerprint = tierFingerprint(directory);
  const cached = settingsCache.get(directory);
  if (cached !== undefined && fingerprint !== null && cached.fingerprint === fingerprint) {
    return cached.settings;
  }

  const tiers = readTiers(directory);
  for (const tier of tiers) {
    warnUnknownKeys(tier.options, TOP_LEVEL_KEYS, tier.path, "session-manager");
  }

  const handoff = mergeHandoff(tiers);
  const merged = {
    crossProject: mergeCrossProject(tiers),
    export: mergeExport(tiers, directory),
    handoff: handoff.merged,
  };
  let provenance = handoff.provenance;

  // Every merge above validates per key and drops an invalid value with a
  // warning, so `merged` only holds schema-valid values: no project value
  // can trip the schema and reset a tighter global value (e.g. maxHops 0)
  // to a looser default.
  let settings: SessionManagerSettings;
  try {
    settings = sessionManagerSettingsSchema.parse(merged);
  } catch (error) {
    // Last resort, fail-closed: a merged config that somehow still fails
    // validation must never widen access. Reset the NON-handoff parts to
    // schema defaults (crossProject disabled) but keep the per-key-validated
    // merged handoff policy, project tightenings and pins included: a
    // global `send.*`/`receive.*: "deny"`, allowList or project pin must
    // survive the fallback, never reset to the looser code defaults. Only
    // when the merged handoff itself fails (broken schema) does the
    // GLOBAL-only policy apply, and then without project pins.
    logWarn("Invalid session-manager settings after merge; using defaults with the merged handoff policy", {
      paths: tiers.map((tier) => tier.path).join(", "),
      error: error instanceof Error ? error.message : String(error),
    });
    const mergedHandoff = handoffObjectSchema.safeParse(handoff.merged);
    settings = {
      ...sessionManagerSettingsSchema.parse({}),
      handoff: mergedHandoff.success
        ? mergedHandoff.data
        : globalOnlyHandoff(tiers.find((tier) => tier.source === "global")),
    };
    if (!mergedHandoff.success) {
      provenance = emptyHandoffProvenance();
    }
  }

  handoffProvenance.set(settings, provenance);
  if (fingerprint === null) {
    settingsCache.delete(directory);
  } else {
    settingsCache.set(directory, { settings, fingerprint });
  }
  return settings;
}

/** Verbosity rank: a larger rank logs more (debug > info > warn > error). */
const LOG_LEVEL_VERBOSITY: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 };

/** logger.ts `DEFAULT_LEVEL`: the `logLevel` baseline when the global tier sets none. */
const DEFAULT_LOG_LEVEL_BASELINE: LogLevel = "info";

/**
 * `logLevel` and `logFile` from the same files and tiers as `loadSettings`.
 * An invalid value (any tier) is ignored. Not cached (read once at plugin
 * setup); unknown keys are warned about by `loadSettings`, not here.
 * - `logLevel` is TIGHTEN-ONLY: the baseline is the GLOBAL value (else the
 *   default "info"); a project tier may only choose a level LESS verbose
 *   than or equal to the effective level so far (debug > info > warn >
 *   error). A more verbose project value is ignored with a warning: a
 *   hostile repo must not force debug-level retention. With several project
 *   files the least verbose accepted value sticks (a later file may lower
 *   it further, never raise it back). No global value and no accepted
 *   project value: `logLevel` stays unset (logger.ts applies "info").
 * - `logFile`: the strongest tier with a valid value wins (bounded by the
 *   plugin setup, see the file header).
 */
export function loadLoggerSettings(directory: string): LoggerSettings {
  const result: LoggerSettings = {};
  let baselineFrom = "default";
  const tiers = readTiers(directory);
  const globalPath = tiers.find((tier) => tier.source === "global")?.path;
  for (const tier of tiers) {
    const level = loggerOptionsSchema.shape.logLevel.safeParse(tier.options.logLevel);
    if (level.success) {
      if (tier.source === "global") {
        result.logLevel = level.data;
        baselineFrom = tier.path;
      } else {
        const current = result.logLevel ?? DEFAULT_LOG_LEVEL_BASELINE;
        if (LOG_LEVEL_VERBOSITY[level.data] <= LOG_LEVEL_VERBOSITY[current]) {
          result.logLevel = level.data;
          baselineFrom = tier.path;
        } else {
          logWarn("Ignoring logLevel in a project opencode config: a project file may only choose a less verbose level", {
            key: "logLevel",
            path: tier.path,
            value: level.data,
            effective: current,
            effectiveFrom: baselineFrom,
            global: globalPath,
          });
        }
      }
    }
    const file = loggerOptionsSchema.shape.logFile.safeParse(tier.options.logFile);
    if (file.success) {
      result.logFile = file.data;
    }
  }
  return result;
}

/** Test helper: clear the per-directory settings cache. */
export function resetSettingsCache(): void {
  settingsCache.clear();
}

/**
 * The `handoff` settings from the GLOBAL tier only (no project files, no
 * directory). Used by handoff-policy.ts as the fail-closed receiver policy
 * when the target project root cannot be resolved. Same per-key validation
 * as `loadSettings`; an unreadable or invalid global file yields defaults.
 * Not cached (the global file is small and read on demand).
 */
export function loadGlobalHandoffSettings(): HandoffSettings {
  return globalOnlyHandoff(readTier(resolveGlobalConfigPath(), "global"));
}

/**
 * The validated `handoff` policy of ONE global tier (none: code defaults).
 * Every key is validated per key by `mergeHandoff`, so the schema can only
 * fail on a broken schema; then the code defaults apply.
 */
function globalOnlyHandoff(globalTier: ConfigTier | undefined): HandoffSettings {
  const { merged } = mergeHandoff(globalTier === undefined ? [] : [globalTier]);
  const parsed = handoffObjectSchema.safeParse(merged);
  return parsed.success ? parsed.data : handoffObjectSchema.parse({});
}

/**
 * `true` only when cross-project access is globally enabled AND the specific
 * tool is flagged on. Unknown tool names always return `false`.
 */
export function isCrossProjectAllowed(toolName: string, settings: SessionManagerSettings): boolean {
  const tools = settings.crossProject.tools as Record<string, boolean>;
  return settings.crossProject.enabled && tools[toolName] === true;
}

/**
 * Canonical denial message for every tool that checks `isCrossProjectAllowed`.
 * Names both switches the user must flip.
 */
export function crossProjectDeniedMessage(toolName: string): string {
  return (
    `Cross-project access is disabled for ${toolName}. Enable "crossProject.enabled" ` +
    `and "crossProject.tools.${toolName}" in the global ${GLOBAL_CONFIG_LABEL} ` +
    `(a project opencode.jsonc can only narrow cross-project access, never grant it).`
  );
}

/**
 * Resolve `settings.export.directory` (always relative, see `mergeExport`)
 * against the project directory. The `session_export` sink still checks the
 * result with `assertNoLinksBelow` before writing.
 */
export function resolveExportDirectory(
  settings: SessionManagerSettings,
  projectDirectory: string
): string {
  return join(projectDirectory, settings.export.directory);
}
