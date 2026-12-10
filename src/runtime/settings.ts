/**
 * Plugin settings: the `options` object of this package's entry in
 * `opencode.jsonc`'s `plugins[]` array (ADR 0009). The legacy
 * `session-manager.jsonc` file is never read.
 *
 * Each config file is read and parsed ON ITS OWN (never through the host's
 * merged `ctx.options`), so every value keeps its provenance. Tiers, weakest
 * first (`readTiers`):
 * - admin:   managed config directory (`platformAdminConfigDir`:
 *            `%ProgramData%\opencode`, `/etc/opencode`,
 *            `/Library/Application Support/opencode`; no macOS plist;
 *            tests inject a directory with `setAdminConfigDirForTests`).
 *            Read like the global file (flat keys = `permissions`).
 *            UNVERIFIED live: the path read and the host's option merge.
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
 * Project tier: ADR 0009's fixed four-file model (admin, global and the two
 * project files) — only the session directory's own two project files are
 * read, never ancestor directories.
 *
 * Two sections inside the options (PLAN_project_receive_grants.md,
 * assumptions 4-10 and 16), routed by the key-class table `MIRRORED_KEYS`:
 * - `permissions`: defaults. Later tier wins, per key: code default < admin
 *   < global < project root file < project `.opencode` file. A project file
 *   MAY loosen a `permissions` value (grants included: receive cells,
 *   `crossProject`). Lists (`handoff.receive.allowList`) are unioned.
 * - `policies`: floors. A policy that is not set is not applied. Set values
 *   from every tier combine by "stricter wins" (deny > ask > allow; lower
 *   number; less verbose log level; `false` over `true`), so a project
 *   policy can only tighten. Effective value = stricter(effective
 *   `permissions` value, combined policies): no tier, no `permissions`
 *   value and no allowList hit (handoff-policy.ts) ever loosens a set
 *   policy. `handoff.receive.blockList` lives here only and is unioned.
 * Mirrored keys (both sections): `crossProject.enabled`,
 * `crossProject.tools.<tool>`, `handoff.maxHops`, `handoff.askTimeoutMs`,
 * `handoff.send.{sameProject,otherProjects}`,
 * `handoff.receive.{sameProject,otherProjects}`, `logLevel`.
 * `permissions` only: `handoff.receive.allowList`, `export.directory`,
 * `logFile`. `policies` only: `handoff.receive.blockList`. Flat only (not
 * in either section, unchanged): `handoff.nonGitTargets`.
 * Known risk (assumption 9): a committed project file can self-grant;
 * project ids can be forged or shared (a clone keeps the id). The real
 * boundaries are a global or admin `policies` floor, the blockList and the
 * host's own permissions.
 *
 * Legacy flat keys (`crossProject`, `handoff.*` except `nonGitTargets`,
 * `logLevel` directly in the options) are accepted for one release with a
 * deprecation warning: in the GLOBAL (and admin) file they map to
 * `permissions`, in a PROJECT file to that file's `policies` (tighten-only,
 * as before). In `permissions` the section value of the same file
 * overrides its flat value; in `policies` both combine (stricter wins).
 * A flat project `handoff.receive.allowList` is ignored with a warning (a
 * flat project key can never grant); so is a flat project mirrored value
 * looser than the effective value so far (recorded in `ignoredGrants`).
 * Flat `export` / `logFile` are read as `permissions` from every tier,
 * without a warning.
 *
 * Invalid values: validated per key with a warning, never forwarded to the
 * schema (a schema failure would reset to looser defaults). Fail closed:
 * - in a `policies` layer of ANY tier (flat project keys included), an
 *   invalid value or a non-object on its path becomes the strictest value
 *   of its class (deny; `maxHops` 0; `askTimeoutMs` 1; `false`; `error`),
 *   so a broken floor never vanishes (in a project tier this only
 *   tightens, like any project policy);
 * - in a `permissions` layer of a NON-project tier, an invalid
 *   allow|ask|deny value (or a non-object `handoff` / `send` / `receive`)
 *   becomes `deny`; other invalid permissions values are ignored.
 * Sender lists: no entry is ever invented. An invalid allowList is ignored
 * whole (fewer grants); the blockList is filtered per element, so an
 * invalid element or value never removes a valid block.
 *
 * `logLevel` and `logFile` (see `loadLoggerSettings`): `logLevel` is a
 * mirrored key (a `policies.logLevel` floor keeps a hostile repo from
 * forcing debug-level retention of full prompt text in audit lines).
 * `logFile`: the strongest tier that sets a valid value wins (project over
 * global). `loadLoggerSettings` keeps no provenance, so the effective
 * `logFile` is bounded by the plugin setup in src/plugin/index.ts
 * REGARDLESS of tier: it must lie under the default log directory or under
 * `<project>/.opencode` (itself verified to sit inside the project).
 *
 * Further rules:
 * - `export.directory`: RELATIVE and INSIDE the project directory only, from
 *   EVERY tier (global included). An absolute, UNC/device, drive-letter or
 *   `~` value, or one that lexically resolves outside the project (`..`) or
 *   holds a reserved name / alternate data stream, is ignored with a warning
 *   naming the tier; the next valid tier wins, else the default
 *   `.opencode/exports`. The `session_export` sink ALWAYS re-checks the
 *   effective directory at write time (`assertNoLinksBelow`: no
 *   symlink/junction below the project root), before and after mkdir.
 * - Defaults: `handoff.send` allow/deny (BREAKING: `otherProjects` was
 *   `ask`), `handoff.receive` allow/deny with empty allowList and
 *   blockList, `maxHops` 3, `askTimeoutMs` 300000, `crossProject` off.
 * - `handoff.nonGitTargets` (allow|ask|deny, default deny, flat only): the
 *   extra receiver cell for ANOTHER project whose root is a non-git
 *   directory fallback root (handoff-policy.ts). Unchanged ladder: grants
 *   only from a non-project file, a project value applies only when as
 *   strict or stricter (a looser one is an ignored grant, recorded in
 *   `getHandoffProvenance(...).ignoredGrants` and warned with both paths),
 *   an invalid non-project value fails closed to deny, an invalid project
 *   value is ignored.
 * - Settings are cached per directory and rebuilt when a tier file's
 *   existence, mtimeMs or size changes (one stat per candidate file per
 *   call; `resetSettingsCache` for tests). NOT every change is detected: a
 *   rewrite that preserves both mtimeMs and size keeps the cached policy
 *   until the process restarts.
 *
 * The home directory is resolved at call time (not at module load) so tests
 * can redirect the global lookup by overriding HOME/USERPROFILE before calling
 * `loadSettings`.
 *
 * Missing files are fine (defaults apply). Unreadable or invalid JSONC is
 * logged as a warning and that WHOLE file is treated as `{}`: its
 * permissions AND its policies are lost (a broken global file loses its
 * floors; the code defaults and the other tiers still apply). Exception: a
 * broken ADMIN file fails closed to the strictest `policies` value of every
 * mirrored access key, `logLevel` excluded (`brokenAdminOptions`); a
 * missing admin file changes nothing (debug line only).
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

import { logDebug, logWarn, type LogLevel } from "./logger";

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
 * policy design: ADR 0009 (docs/adr/0009_project_receive_grants.md)).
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

/** Sender-side defaults: same project goes through, other projects are denied. */
export const DEFAULT_HANDOFF_SEND: Readonly<{ sameProject: HandoffEffect; otherProjects: HandoffEffect }> = {
  sameProject: "allow",
  otherProjects: "deny",
};

/**
 * Receiver-side defaults: same project goes through, other projects are
 * denied, no trusted and no blocked senders.
 */
export const DEFAULT_HANDOFF_RECEIVE: Readonly<{
  sameProject: HandoffEffect;
  otherProjects: HandoffEffect;
  allowList: readonly string[];
  blockList: readonly string[];
}> = {
  sameProject: "allow",
  otherProjects: "deny",
  allowList: [],
  blockList: [],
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
  /** Trusted sender project ids, unioned over the `permissions` tiers. */
  allowList: z.array(z.string().min(1)).default(() => []),
  /** Blocked sender project ids, unioned over the `policies` tiers (absolute deny). */
  blockList: z.array(z.string().min(1)).default(() => []),
});

function defaultHandoffSend(): z.input<typeof handoffSendObjectSchema> {
  return { ...DEFAULT_HANDOFF_SEND };
}

function defaultHandoffReceive(): z.input<typeof handoffReceiveObjectSchema> {
  return {
    sameProject: DEFAULT_HANDOFF_RECEIVE.sameProject,
    otherProjects: DEFAULT_HANDOFF_RECEIVE.otherProjects,
    allowList: [],
    blockList: [],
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

/** The two sides of the receive cells, before they are combined. */
export interface HandoffReceiveLayers {
  /** Effective `permissions` value per cell (later tier wins, else the code default). */
  permissions: { sameProject: HandoffEffect; otherProjects: HandoffEffect };
  /** Combined `policies` floor per cell (stricter wins over tiers); `null` = no policy set. */
  policies: { sameProject: HandoffEffect | null; otherProjects: HandoffEffect | null };
}

/**
 * Provenance of the merged handoff policy, kept OUTSIDE the settings object
 * (so it is not a config key and cannot be set from a file).
 * `settings.handoff.receive.{sameProject,otherProjects}` hold the EFFECTIVE
 * cells (stricter of both sides); `receive` here keeps the sides apart for
 * the resolver (an allowList hit replaces the permissions side only, the
 * policies floor still applies, assumptions 11 and 16).
 */
export interface HandoffProvenance {
  receive: HandoffReceiveLayers;
  ignoredGrants: IgnoredHandoffGrant[];
}

const handoffProvenance = new WeakMap<SessionManagerSettings, HandoffProvenance>();

/**
 * The handoff provenance recorded by `loadSettings` for `settings`. A
 * settings object not produced by `loadSettings` (hand-built, tests): the
 * permissions side is its effective receive cells, no policies, no
 * ignored grants.
 */
export function getHandoffProvenance(settings: SessionManagerSettings): HandoffProvenance {
  return (
    handoffProvenance.get(settings) ?? {
      receive: {
        permissions: {
          sameProject: settings.handoff.receive.sameProject,
          otherProjects: settings.handoff.receive.otherProjects,
        },
        policies: { sameProject: null, otherProjects: null },
      },
      ignoredGrants: [],
    }
  );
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

/** Verbosity rank: a larger rank logs more (debug > info > warn > error). */
const LOG_LEVEL_VERBOSITY: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 };

/**
 * Key classes of the mirrored keys: how a value is validated and which of
 * two values is the stricter one (rule 6).
 * - `effect`: allow|ask|deny, deny > ask > allow;
 * - `count`: non-negative integer, lower is stricter;
 * - `positive`: positive integer, lower is stricter;
 * - `flag`: boolean, `false` over `true`;
 * - `level`: log level, less verbose is stricter.
 */
type KeyClass = "effect" | "count" | "positive" | "flag" | "level";

const KEY_CLASS_SCHEMA: Record<KeyClass, z.ZodType<unknown>> = {
  effect: handoffEffectSchema,
  count: z.number().int().min(0),
  positive: z.number().int().positive(),
  flag: z.boolean(),
  level: loggerOptionsSchema.shape.logLevel,
};

const KEY_CLASS_EXPECTED: Record<KeyClass, string> = {
  effect: "one of allow, ask, deny",
  count: "a non-negative integer",
  positive: "a positive integer",
  flag: "a boolean",
  level: "one of error, warn, info, debug",
};

/** The stricter of two valid values of `kind`. */
function stricterValue(kind: KeyClass, a: unknown, b: unknown): unknown {
  switch (kind) {
    case "effect":
      return stricterEffect(a as HandoffEffect, b as HandoffEffect);
    case "count":
    case "positive":
      return Math.min(a as number, b as number);
    case "flag":
      return (a as boolean) && (b as boolean);
    case "level":
      return LOG_LEVEL_VERBOSITY[a as LogLevel] <= LOG_LEVEL_VERBOSITY[b as LogLevel] ? a : b;
  }
}

/** One key mirrored in `permissions` and `policies` (assumption 4). */
interface MirroredKey {
  /** Path below the section, e.g. `["handoff", "send", "otherProjects"]`. */
  path: readonly string[];
  kind: KeyClass;
  /** Code default; `undefined` = left to the consumer (logLevel: logger.ts). */
  fallback: unknown;
}

/**
 * The key-class table: every key mirrored in both sections. Keys NOT here:
 * `handoff.receive.allowList` (permissions, union), `handoff.receive.blockList`
 * (policies, union), `export.directory` and `logFile` (permissions only,
 * path validation), `handoff.nonGitTargets` (flat only, unchanged ladder).
 */
const MIRRORED_KEYS: readonly MirroredKey[] = [
  { path: ["crossProject", "enabled"], kind: "flag", fallback: false },
  ...TOOL_NAMES.map((name): MirroredKey => ({
    path: ["crossProject", "tools", name],
    kind: "flag",
    fallback: DEFAULT_TOOL_FLAGS[name],
  })),
  { path: ["handoff", "maxHops"], kind: "count", fallback: DEFAULT_MAX_HOPS },
  { path: ["handoff", "askTimeoutMs"], kind: "positive", fallback: DEFAULT_HANDOFF_ASK_TIMEOUT_MS },
  { path: ["handoff", "send", "sameProject"], kind: "effect", fallback: DEFAULT_HANDOFF_SEND.sameProject },
  { path: ["handoff", "send", "otherProjects"], kind: "effect", fallback: DEFAULT_HANDOFF_SEND.otherProjects },
  { path: ["handoff", "receive", "sameProject"], kind: "effect", fallback: DEFAULT_HANDOFF_RECEIVE.sameProject },
  { path: ["handoff", "receive", "otherProjects"], kind: "effect", fallback: DEFAULT_HANDOFF_RECEIVE.otherProjects },
  { path: ["logLevel"], kind: "level", fallback: undefined },
];

/**
 * Known-key trees, per section, for the unknown-key warnings. A nested
 * object is a sub-section, `true` a leaf.
 */
interface KeyTree {
  [key: string]: true | KeyTree;
}

const CROSS_PROJECT_TREE: KeyTree = {
  enabled: true,
  tools: Object.fromEntries(TOOL_NAMES.map((name) => [name, true])) as KeyTree,
};
const SEND_TREE: KeyTree = { sameProject: true, otherProjects: true };

const PERMISSIONS_TREE: KeyTree = {
  crossProject: CROSS_PROJECT_TREE,
  handoff: {
    maxHops: true,
    askTimeoutMs: true,
    send: SEND_TREE,
    receive: { sameProject: true, otherProjects: true, allowList: true },
  },
  logLevel: true,
  export: { directory: true },
  logFile: true,
};

const POLICIES_TREE: KeyTree = {
  crossProject: CROSS_PROJECT_TREE,
  handoff: {
    maxHops: true,
    askTimeoutMs: true,
    send: SEND_TREE,
    receive: { sameProject: true, otherProjects: true, blockList: true },
  },
  logLevel: true,
};

/** Top level of the options: both sections plus the flat (legacy) keys. */
const TOP_LEVEL_TREE: KeyTree = {
  permissions: true,
  policies: true,
  crossProject: CROSS_PROJECT_TREE,
  handoff: {
    maxHops: true,
    askTimeoutMs: true,
    nonGitTargets: true,
    send: SEND_TREE,
    receive: { sameProject: true, otherProjects: true, allowList: true },
  },
  logLevel: true,
  export: { directory: true },
  logFile: true,
};

/** Flat keys that are legacy aliases of a mirrored key (warned, assumption 10). */
const LEGACY_FLAT_KEYS = ["crossProject", "handoff", "logLevel"] as const;

/**
 * Tier sources, weakest first. `admin` is the managed config file (A3):
 * treated like `global` (trusted, flat keys = permissions), except that a
 * broken admin file fails closed (`readTier`).
 */
type ConfigSource = "admin" | "global" | "project";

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
 * Test seam for the admin directory (`setAdminConfigDirForTests`): a module
 * variable, NOT a config key and NOT an env var, so no project file can
 * redirect it. `undefined` = the platform directory, `null` = no admin tier.
 */
let adminConfigDirOverride: string | null | undefined;

/**
 * Test helper: point the admin tier at `dir` (a temp dir), `null` to read no
 * admin tier, `undefined` to restore the platform directory. Clears the
 * settings cache.
 */
export function setAdminConfigDirForTests(dir: string | null | undefined): void {
  adminConfigDirOverride = dir;
  settingsCache.clear();
}

/**
 * The platform's managed config directory (assumption 3):
 * `%ProgramData%\opencode` on Windows (`C:\ProgramData` when the variable is
 * unset or not a local absolute path), `/Library/Application Support/opencode`
 * on macOS, `/etc/opencode` elsewhere. The macOS MDM plist is NOT read.
 * UNVERIFIED live: whether the host lets managed config carry plugin
 * `options`, and how the host itself merges them across tiers (the plugin
 * reads this file on its own, ADR 0007 style).
 */
function platformAdminConfigDir(): string {
  if (process.platform === "win32") {
    // The directory comes from the PROCESS environment (never from a config
    // file): a user able to change the host's environment can redirect or
    // drop the admin tier. Residual risk, documented in the ADR.
    const programData = process.env.ProgramData;
    const base = programData !== undefined && isSafeLocalAbsolutePath(programData) ? programData : "C:\\ProgramData";
    return join(base, "opencode");
  }
  if (process.platform === "darwin") {
    return "/Library/Application Support/opencode";
  }
  return "/etc/opencode";
}

/** Admin (managed) config directories, weakest first (PLAN Epic A row A3). */
function adminConfigDirs(): string[] {
  if (adminConfigDirOverride === null) {
    return [];
  }
  return [adminConfigDirOverride ?? platformAdminConfigDir()];
}

/**
 * Cheap fingerprint of every candidate config file `readTiers(directory)`
 * may read: for each tier directory (admin, global, `<dir>`,
 * `<dir>/.opencode`) both `opencode.jsonc` and `opencode.json` (the
 * `.jsonc`-else-`.json` choice of `resolveConfigFile` flips when a file
 * appears or disappears). One `stat` per file: existence, mtimeMs, size.
 * `null` on any stat error other than "absent": the caller treats that as
 * "changed" (fail closed, never serve a possibly stale policy).
 */
function tierFingerprint(directory: string): string | null {
  const dirs = [...adminConfigDirs(), globalConfigDir(), directory, join(directory, ".opencode")];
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
 * Read and JSONC-parse a config file. A missing or empty file is `{}`
 * (normal, no warning). An unreadable file, invalid syntax, or a non-object
 * top-level value is non-fatal: warned and returned as `null` ("broken";
 * `readTier` decides what that means for the tier).
 */
function readJsoncFile(path: string, source: ConfigSource): Record<string, unknown> | null {
  const exists = existsSync(path);
  if (source === "admin") {
    logDebug(exists ? "Reading admin opencode config" : "No admin opencode config", { path });
  }
  if (!exists) {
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
    return null;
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
      return null;
    }
    if (isPlainObject(parsed)) {
      return parsed;
    }
    logWarn(`Ignoring ${source} opencode config: not a JSON object`, { path });
    return null;
  } catch (error) {
    logWarn(`Failed to parse ${source} opencode config`, {
      path,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function isOwnPackage(value: unknown): boolean {
  return typeof value === "string" && (value === PACKAGE_NAME || value.startsWith(`${PACKAGE_NAME}@`));
}

/**
 * The `options` of this package's first `plugins[]` entry in one parsed
 * config file, `{}` when there is no such entry or no options, `null`
 * (broken, warned) when the entry's `options` is not an object.
 */
function extractPluginOptions(
  config: Record<string, unknown>,
  path: string,
  source: ConfigSource
): Record<string, unknown> | null {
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
    return null;
  }
  return entry.options;
}

/**
 * What a BROKEN admin file (present, but unreadable, unparsable, not an
 * object, or with non-object plugin options) reads as: a `policies` floor
 * with the strictest value of every mirrored ACCESS key (deny; `maxHops` 0;
 * `askTimeoutMs` 1; `false`), the same class rule as an invalid policy
 * (A1). The admin file may hold floors, so losing it must never loosen
 * anything. `logLevel` is left unset: it carries no access decision, and an
 * `error` floor would drop the broken-file warning and every deny audit
 * line from the log. No sender list is invented.
 */
function brokenAdminOptions(): Record<string, unknown> {
  const policies: Record<string, unknown> = {};
  for (const key of MIRRORED_KEYS) {
    if (key.kind !== "level") {
      setPath(policies, key.path, KEY_CLASS_STRICTEST[key.kind]);
    }
  }
  return { policies };
}

/**
 * One tier file. Broken (`null` from the readers, already warned): an admin
 * file fails closed (`brokenAdminOptions`), any other tier reads as `{}`
 * (see the file header).
 */
function readTier(path: string, source: ConfigSource): ConfigTier {
  const config = readJsoncFile(path, source);
  const options = config === null ? null : extractPluginOptions(config, path, source);
  if (options !== null) {
    return { source, path, options };
  }
  if (source === "admin") {
    logWarn("Broken admin opencode config: failing closed to the strictest policies value of every mirrored access key", {
      path,
    });
    return { source, path, options: brokenAdminOptions() };
  }
  return { source, path, options: {} };
}

/** Admin tier, then global, then the project tiers, weakest to strongest. */
function readTiers(directory: string): ConfigTier[] {
  return [...readTrustedTiers(), ...resolveProjectConfigPaths(directory).map((path) => readTier(path, "project"))];
}

/**
 * The non-project tiers, weakest first: the admin file (`adminConfigDirs`),
 * then the global file.
 */
function readTrustedTiers(): ConfigTier[] {
  return [
    ...adminConfigDirs().map((dir) => readTier(resolveConfigFile(dir), "admin")),
    readTier(resolveGlobalConfigPath(), "global"),
  ];
}

/** logger.ts `DEFAULT_LEVEL`: what a `logLevel` policy is compared with when no tier sets the permission. */
const DEFAULT_LOG_LEVEL_BASELINE: LogLevel = "info";

type Section = "permissions" | "policies";

/** One source object of a section in one tier file. */
interface SectionLayer {
  tier: ConfigTier;
  section: Section;
  /** Path from the options root: `[]` for the flat (legacy) keys, else `[section]`. */
  prefix: readonly string[];
}

/**
 * The layers of one tier file, weakest first: its flat keys (admin/global:
 * `permissions`, project: `policies`, assumption 10), then its
 * `permissions` and its `policies` section. In `permissions` a later layer
 * wins, so a section value overrides the same file's flat value; `policies`
 * layers combine by stricter-wins.
 */
function tierLayers(tier: ConfigTier): SectionLayer[] {
  return [
    { tier, section: tier.source === "project" ? "policies" : "permissions", prefix: [] },
    { tier, section: "permissions", prefix: ["permissions"] },
    { tier, section: "policies", prefix: ["policies"] },
  ];
}

type Lookup =
  | { state: "absent" }
  | { state: "value"; value: unknown }
  | { state: "badParent"; parent: string };

/** Walk `path` from the options root; a non-object on the way is `badParent`. */
function lookup(options: Record<string, unknown>, path: readonly string[]): Lookup {
  let current: unknown = options;
  for (let index = 0; index < path.length; index += 1) {
    if (!isPlainObject(current)) {
      return { state: "badParent", parent: path.slice(0, index).join(".") };
    }
    const next: unknown = current[path[index]];
    if (next === undefined) {
      return { state: "absent" };
    }
    current = next;
  }
  return { state: "value", value: current };
}

/** Per-merge state: warning de-duplication and the ignored grants. */
interface MergeContext {
  /** `true`: no warnings (a second read of the same files, `loadLoggerSettings`). */
  silent: boolean;
  warned: Set<string>;
  ignoredGrants: IgnoredHandoffGrant[];
}

function newMergeContext(silent: boolean): MergeContext {
  return { silent, warned: new Set(), ignoredGrants: [] };
}

function warnOnce(context: MergeContext, dedupe: string, message: string, extra: Record<string, unknown>): void {
  if (context.silent || context.warned.has(dedupe)) {
    return;
  }
  context.warned.add(dedupe);
  logWarn(message, extra);
}

/** Warn about unknown keys in `value` against `tree`, recursing into known sub-sections. */
function warnUnknownTree(value: Record<string, unknown>, tree: KeyTree, path: string, label: string): void {
  warnUnknownKeys(value, Object.keys(tree), path, label);
  for (const [key, sub] of Object.entries(tree)) {
    const child = value[key];
    if (sub !== true && isPlainObject(child)) {
      warnUnknownTree(child, sub, path, label === "session-manager" ? key : `${label}.${key}`);
    }
  }
}

/** Unknown-key, malformed-section and deprecated-flat-key warnings for one tier file. */
function checkTierKeys(tier: ConfigTier): void {
  warnUnknownTree(tier.options, TOP_LEVEL_TREE, tier.path, "session-manager");
  for (const [section, tree] of [
    ["permissions", PERMISSIONS_TREE],
    ["policies", POLICIES_TREE],
  ] as const) {
    const value = tier.options[section];
    if (value === undefined) {
      continue;
    }
    if (!isPlainObject(value)) {
      const outcome =
        section === "policies"
          ? "failing closed to the strictest value of every mirrored key"
          : tier.source === "project"
            ? "ignoring it"
            : "failing closed to deny on its handoff cells";
      logWarn(`Invalid ${section} in a ${tier.source} opencode config: not a JSON object; ${outcome}`, {
        path: tier.path,
      });
      continue;
    }
    warnUnknownTree(value, tree, tier.path, section);
  }

  const legacy: string[] = LEGACY_FLAT_KEYS.filter((key) => key !== "handoff" && tier.options[key] !== undefined);
  const flatHandoff = tier.options.handoff;
  if (flatHandoff !== undefined && (!isPlainObject(flatHandoff) || Object.keys(flatHandoff).some((key) => key !== "nonGitTargets"))) {
    legacy.push("handoff");
  }
  if (legacy.length > 0) {
    const mapsTo: Section = tier.source === "project" ? "policies" : "permissions";
    logWarn(
      `Deprecated flat session-manager keys in a ${tier.source} opencode config: read as "${mapsTo}" for one release; move them into "${mapsTo}"`,
      { path: tier.path, keys: legacy.join(", "), mapsTo }
    );
  }
}

/** The strictest valid value of each key class: what an invalid policy fails closed to. */
const KEY_CLASS_STRICTEST: Record<KeyClass, unknown> = {
  effect: "deny",
  count: 0,
  positive: 1,
  flag: false,
  level: "error",
};

/**
 * One mirrored key from one layer: the validated value, or `undefined` when
 * unset or ignored. Fail closed (warned):
 * - a `policies` layer, ANY tier (project included, flat project keys
 *   included): an invalid value, or a non-object on its path, reads as the
 *   strictest value of its class (`KEY_CLASS_STRICTEST`), so a broken floor
 *   never disappears. In a project tier this can only tighten, like any
 *   project policy.
 * - a `permissions` layer of a NON-project tier: an invalid allow|ask|deny
 *   value (or a non-object on its path) reads as `deny`; any other invalid
 *   value is ignored (the code default or a weaker tier stays; a policy
 *   still bounds it).
 * - a project `permissions` layer: an invalid value is ignored.
 */
function readMirroredValue(layer: SectionLayer, key: MirroredKey, context: MergeContext): unknown {
  const { tier } = layer;
  const found = lookup(tier.options, [...layer.prefix, ...key.path]);
  if (found.state === "absent") {
    return undefined;
  }
  const failValue =
    layer.section === "policies"
      ? KEY_CLASS_STRICTEST[key.kind]
      : key.kind === "effect" && tier.source !== "project"
        ? "deny"
        : undefined;
  const outcome = failValue === undefined ? "ignoring it" : `failing closed to ${String(failValue)}`;
  if (found.state === "badParent") {
    const parent = found.parent;
    warnOnce(context, `${tier.path}|${parent}|${outcome}`, `Invalid ${parent} in a ${tier.source} opencode config: not a JSON object; ${outcome}`, {
      path: tier.path,
    });
    return failValue;
  }
  const parsed = KEY_CLASS_SCHEMA[key.kind].safeParse(found.value);
  if (parsed.success) {
    return parsed.data;
  }
  const name = [...layer.prefix, ...key.path].join(".");
  warnOnce(context, `${tier.path}|${name}`, `Invalid ${name} in a ${tier.source} opencode config: not ${KEY_CLASS_EXPECTED[key.kind]}; ${outcome}`, {
    path: tier.path,
    value: String(found.value),
  });
  return failValue;
}

/** The two sides and the effective value of one mirrored key. */
interface MirroredValue {
  /** Rule 5: later tier wins, else the code default. */
  permissions: unknown;
  /** Rule 6: stricter-wins over every set policy; `undefined` = no policy set. */
  policies: unknown;
  /** stricter(permissions, policies); `undefined` only for an unset logLevel. */
  effective: unknown;
}

/** stricter(permissions, policies); an unset logLevel permission compares as the logger default. */
function effectiveValue(key: MirroredKey, permissions: unknown, policies: unknown): unknown {
  if (policies === undefined) {
    return permissions;
  }
  const base = permissions ?? (key.kind === "level" ? DEFAULT_LOG_LEVEL_BASELINE : policies);
  return stricterValue(key.kind, base, policies);
}

function mergeMirroredKey(tiers: ConfigTier[], key: MirroredKey, context: MergeContext): MirroredValue {
  let permissions: unknown = key.fallback;
  let policies: unknown = undefined;
  // The file that last changed the effective value (for the ignored-grant record).
  let effectiveFrom = "default";
  for (const tier of tiers) {
    for (const layer of tierLayers(tier)) {
      const value = readMirroredValue(layer, key, context);
      if (value === undefined) {
        continue;
      }
      const before = effectiveValue(key, permissions, policies);
      if (layer.section === "permissions") {
        permissions = value;
      } else {
        if (tier.source === "project" && layer.prefix.length === 0 && before !== undefined) {
          recordLooserFlatProjectValue(context, key, tier, value, before, effectiveFrom);
        }
        policies = policies === undefined ? value : stricterValue(key.kind, policies, value);
      }
      if (effectiveValue(key, permissions, policies) !== before) {
        effectiveFrom = tier.path;
      }
    }
  }
  return { permissions, policies, effective: effectiveValue(key, permissions, policies) };
}

/**
 * A flat PROJECT key is a policy (tighten-only, assumption 10): a value
 * looser than the effective value so far has no effect. Record it in
 * `ignoredGrants` and warn, as the old tighten-only ladder did.
 */
function recordLooserFlatProjectValue(
  context: MergeContext,
  key: MirroredKey,
  tier: ConfigTier,
  value: unknown,
  effective: unknown,
  effectiveFrom: string
): void {
  if (stricterValue(key.kind, value, effective) === value) {
    return;
  }
  const name = key.path.join(".");
  const grant: IgnoredHandoffGrant = {
    key: name,
    path: tier.path,
    value: String(value),
    effective: String(effective),
    effectiveFrom,
  };
  context.ignoredGrants.push(grant);
  warnOnce(
    context,
    `${tier.path}|${name}|flatGrant`,
    `Ignoring ${name} in a project opencode config: a flat project key is read as a policy and may only tighten; use "permissions.${name}" to override a default`,
    { ...grant }
  );
}

function setPath(target: Record<string, unknown>, path: readonly string[], value: unknown): void {
  let current = target;
  for (const segment of path.slice(0, -1)) {
    const next = current[segment];
    if (isPlainObject(next)) {
      current = next;
    } else {
      const created: Record<string, unknown> = {};
      current[segment] = created;
      current = created;
    }
  }
  current[path[path.length - 1]] = value;
}

/**
 * `handoff.receive.allowList` (union of every `permissions` layer: section
 * of every tier, plus the flat key of an admin/global file) or
 * `handoff.receive.blockList` (union of every `policies` section). A flat
 * project allowList is ignored and recorded (a flat project key can never
 * grant). An invalid allowList is ignored whole with a warning (fewer
 * grants, fail-safe). The blockList is filtered PER ELEMENT
 * (`addValidBlockListEntries`): valid ids are always kept, so an invalid
 * element or value can never remove a block.
 */
function mergeSenderList(tiers: ConfigTier[], name: "allowList" | "blockList", context: MergeContext): string[] {
  const listSchema = handoffReceiveObjectSchema.shape[name];
  const result = new Set<string>();
  for (const tier of tiers) {
    for (const layer of tierLayers(tier)) {
      const found = lookup(tier.options, [...layer.prefix, "handoff", "receive", name]);
      if (found.state !== "value") {
        continue;
      }
      const label = [...layer.prefix, "handoff", "receive", name].join(".");
      const accepted =
        name === "allowList" ? layer.section === "permissions" : layer.prefix[0] === "policies";
      if (!accepted) {
        if (name === "allowList" && layer.prefix.length === 0) {
          const effective = JSON.stringify([...result]);
          context.ignoredGrants.push({
            key: "handoff.receive.allowList",
            path: tier.path,
            value: JSON.stringify(found.value),
            effective,
            effectiveFrom: "permissions",
          });
          warnOnce(
            context,
            `${tier.path}|${label}|flat`,
            'Ignoring the flat handoff.receive.allowList in a project opencode config: a flat project key is read as a policy and can never grant; use "permissions.handoff.receive.allowList"',
            { path: tier.path, value: JSON.stringify(found.value), effective }
          );
        }
        continue;
      }
      if (name === "blockList") {
        // Per element: an invalid element must never un-block the valid ones.
        addValidBlockListEntries(result, found.value, label, tier, context);
        continue;
      }
      const parsed = listSchema.safeParse(found.value);
      if (!parsed.success) {
        warnOnce(context, `${tier.path}|${label}`, `Ignoring ${label} in a ${tier.source} opencode config: not an array of non-empty strings`, {
          path: tier.path,
          value: JSON.stringify(found.value),
        });
        continue;
      }
      for (const id of parsed.data) {
        result.add(id);
      }
    }
  }
  return [...result];
}

/**
 * Add every valid (non-empty string) element of one `blockList` value to
 * `result`. Invalid elements are dropped with a warning; a non-array value
 * adds nothing and warns. Nothing already in `result` is ever removed.
 */
function addValidBlockListEntries(
  result: Set<string>,
  value: unknown,
  label: string,
  tier: ConfigTier,
  context: MergeContext
): void {
  const elementSchema = z.string().min(1);
  if (!Array.isArray(value)) {
    warnOnce(context, `${tier.path}|${label}`, `Ignoring ${label} in a ${tier.source} opencode config: not an array of non-empty strings; no entries added, none removed`, {
      path: tier.path,
      value: JSON.stringify(value),
    });
    return;
  }
  const invalid: unknown[] = [];
  for (const element of value) {
    const parsed = elementSchema.safeParse(element);
    if (parsed.success) {
      result.add(parsed.data);
    } else {
      invalid.push(element);
    }
  }
  if (invalid.length > 0) {
    warnOnce(context, `${tier.path}|${label}|elements`, `Ignoring invalid ${label} entries in a ${tier.source} opencode config: not non-empty strings; the valid entries are kept`, {
      path: tier.path,
      invalid: JSON.stringify(invalid),
    });
  }
}

/**
 * `handoff.nonGitTargets` (flat only, unchanged ladder): a non-project
 * value sets it (invalid: fail closed to deny); a project value applies
 * only when as strict or stricter, a looser one is an ignored grant; an
 * invalid project value is ignored.
 */
function mergeNonGitTargets(tiers: ConfigTier[], context: MergeContext): HandoffEffect {
  let current: HandoffEffect = DEFAULT_HANDOFF_NON_GIT_TARGETS;
  let from = "default";
  for (const tier of tiers) {
    const found = lookup(tier.options, ["handoff", "nonGitTargets"]);
    if (found.state !== "value") {
      continue;
    }
    const parsed = handoffEffectSchema.safeParse(found.value);
    if (tier.source !== "project") {
      if (!parsed.success) {
        warnOnce(context, `${tier.path}|nonGitTargets`, `Invalid handoff.nonGitTargets in the ${tier.source} opencode config: not one of allow, ask, deny; failing closed to deny`, {
          path: tier.path,
          value: String(found.value),
        });
      }
      current = parsed.success ? parsed.data : "deny";
      from = tier.path;
      continue;
    }
    if (!parsed.success) {
      warnOnce(context, `${tier.path}|nonGitTargets`, "Ignoring handoff.nonGitTargets in a project opencode config: not one of allow, ask, deny", {
        path: tier.path,
        value: String(found.value),
      });
      continue;
    }
    if (HANDOFF_EFFECT_RANK[parsed.data] < HANDOFF_EFFECT_RANK[current]) {
      context.ignoredGrants.push({
        key: "handoff.nonGitTargets",
        path: tier.path,
        value: parsed.data,
        effective: current,
        effectiveFrom: from,
      });
      warnOnce(
        context,
        `${tier.path}|nonGitTargets|grant`,
        "Ignoring handoff.nonGitTargets in a project opencode config: a project file may only tighten it (allow > ask > deny)",
        { key: "handoff.nonGitTargets", path: tier.path, value: parsed.data, effective: current, effectiveFrom: from }
      );
      continue;
    }
    current = parsed.data;
    from = tier.path;
  }
  return current;
}

/** The merged (still unparsed) settings object plus what stays outside it. */
interface MergeResult {
  merged: Record<string, unknown>;
  provenance: HandoffProvenance;
  logLevel: LogLevel | undefined;
}

/**
 * Merge every tier: the key-class table (rules 5 and 6), the sender lists,
 * `nonGitTargets`, and (with a project `directory`) `export`. Every value
 * is validated per key, so `merged` only holds schema-valid values.
 */
function mergeTiers(tiers: ConfigTier[], directory: string | null, silent: boolean): MergeResult {
  const context = newMergeContext(silent);
  if (!silent) {
    for (const tier of tiers) {
      checkTierKeys(tier);
    }
  }

  const merged: Record<string, unknown> = {};
  const sides = new Map<string, MirroredValue>();
  for (const key of MIRRORED_KEYS) {
    const value = mergeMirroredKey(tiers, key, context);
    sides.set(key.path.join("."), value);
    if (value.effective !== undefined && key.path[0] !== "logLevel") {
      setPath(merged, key.path, value.effective);
    }
  }
  setPath(merged, ["handoff", "receive", "allowList"], mergeSenderList(tiers, "allowList", context));
  setPath(merged, ["handoff", "receive", "blockList"], mergeSenderList(tiers, "blockList", context));
  setPath(merged, ["handoff", "nonGitTargets"], mergeNonGitTargets(tiers, context));
  if (directory !== null) {
    merged.export = mergeExport(tiers, directory);
  }

  const cell = (name: "sameProject" | "otherProjects") => sides.get(`handoff.receive.${name}`) as MirroredValue;
  const policy = (name: "sameProject" | "otherProjects") => (cell(name).policies as HandoffEffect | undefined) ?? null;
  const provenance: HandoffProvenance = {
    receive: {
      permissions: {
        sameProject: cell("sameProject").permissions as HandoffEffect,
        otherProjects: cell("otherProjects").permissions as HandoffEffect,
      },
      policies: { sameProject: policy("sameProject"), otherProjects: policy("otherProjects") },
    },
    ignoredGrants: context.ignoredGrants,
  };
  return { merged, provenance, logLevel: sides.get("logLevel")?.effective as LogLevel | undefined };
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
 * Merge `export` (`permissions` only; per tier the flat key, then
 * `permissions.export`): the strongest valid `directory` wins. From
 * EVERY tier (global included) the value must be relative and resolve inside
 * the project directory: otherwise an unprompted same-project
 * `session_export` could write anywhere (for example into
 * `~/.config/opencode/agents`). A rejected value is ignored with a warning
 * naming its tier; the previous valid tier (else the default) stays.
 */
function mergeExport(tiers: ConfigTier[], directory: string): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  const sources = tiers.flatMap((tier) => [
    { tier, values: extractObject(tier.options, "export") },
    { tier, values: extractObject(extractObject(tier.options, "permissions") ?? {}, "export") },
  ]);
  for (const { tier, values } of sources) {
    if (!values) {
      continue;
    }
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
 * Load session-manager settings for a project directory: the plugin options
 * of every tier file, merged per the file header (`permissions` later tier
 * wins, `policies` stricter wins, effective = stricter of both), validated
 * against the zod schema with defaults applied for anything absent. Result
 * is cached per `directory` together with a fingerprint of the tier files
 * (`tierFingerprint`: existence, mtimeMs and size of each candidate file);
 * every call re-stats them and rebuilds when any file changed, appeared or
 * disappeared, or when a stat fails (fail closed: no cache use). The
 * fingerprint is taken BEFORE the files are read, so a write racing the
 * read is caught on the next call (unless it preserves both mtimeMs and
 * size: then the cached policy stays until restart).
 * `resetSettingsCache()` still clears everything (tests).
 */
export function loadSettings(directory: string): SessionManagerSettings {
  const fingerprint = tierFingerprint(directory);
  const cached = settingsCache.get(directory);
  if (cached !== undefined && fingerprint !== null && cached.fingerprint === fingerprint) {
    return cached.settings;
  }

  const tiers = readTiers(directory);
  const result = mergeTiers(tiers, directory, false);
  let provenance = result.provenance;

  let settings: SessionManagerSettings;
  try {
    settings = sessionManagerSettingsSchema.parse(result.merged);
  } catch (error) {
    // Last resort, fail-closed: a merged config that somehow still fails
    // validation must never widen access. Reset the NON-handoff parts to
    // schema defaults (crossProject disabled) but keep the per-key-validated
    // merged handoff policy; only when that fails too do the non-project
    // tiers alone apply.
    logWarn("Invalid session-manager settings after merge; using defaults with the merged handoff policy", {
      paths: tiers.map((tier) => tier.path).join(", "),
      error: error instanceof Error ? error.message : String(error),
    });
    const mergedHandoff = handoffObjectSchema.safeParse(result.merged.handoff);
    if (mergedHandoff.success) {
      settings = { ...sessionManagerSettingsSchema.parse({}), handoff: mergedHandoff.data };
    } else {
      const trusted = trustedHandoff();
      settings = { ...sessionManagerSettingsSchema.parse({}), handoff: trusted.handoff };
      provenance = trusted.provenance;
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

/**
 * `logLevel` and `logFile` from the same files and tiers as `loadSettings`.
 * Not cached (read once at plugin setup); warnings come from `loadSettings`,
 * not here.
 * - `logLevel`: a mirrored key (permissions later wins, policies stricter
 *   wins, effective = the less verbose of both). No tier sets it: unset
 *   (logger.ts applies "info").
 * - `logFile`: `permissions` only (flat key read as such in every tier);
 *   the strongest tier with a valid value wins (bounded by the plugin setup,
 *   see the file header).
 */
export function loadLoggerSettings(directory: string): LoggerSettings {
  const tiers = readTiers(directory);
  const result: LoggerSettings = {};
  const { logLevel } = mergeTiers(tiers, null, true);
  if (logLevel !== undefined) {
    result.logLevel = logLevel;
  }
  for (const tier of tiers) {
    for (const source of [tier.options, extractObject(tier.options, "permissions")]) {
      const file = loggerOptionsSchema.shape.logFile.safeParse(source?.logFile);
      if (file.success) {
        result.logFile = file.data;
      }
    }
  }
  return result;
}

/** Test helper: clear the per-directory settings cache. */
export function resetSettingsCache(): void {
  settingsCache.clear();
}

/**
 * The `handoff` settings from the NON-project tiers only (admin and
 * global; no project files, no directory). Used by handoff-policy.ts as the
 * fail-closed receiver policy when the target project root cannot be
 * resolved (assumption 12): same merge rules, so each receive cell is the
 * stricter of the effective `permissions` value and the `policies` floor,
 * and the blockList is kept. Not cached.
 */
export function loadGlobalHandoffSettings(): HandoffSettings {
  return trustedHandoff().handoff;
}

/** The validated `handoff` policy of the non-project tiers (schema failure: code defaults). */
function trustedHandoff(): { handoff: HandoffSettings; provenance: HandoffProvenance } {
  const { merged, provenance } = mergeTiers(readTrustedTiers(), null, false);
  const parsed = handoffObjectSchema.safeParse(merged.handoff);
  return { handoff: parsed.success ? parsed.data : handoffObjectSchema.parse({}), provenance };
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
    `Cross-project access is disabled for ${toolName}. Enable "permissions.crossProject.enabled" ` +
    `and "permissions.crossProject.tools.${toolName}" in the global ${GLOBAL_CONFIG_LABEL} ` +
    `or in the project opencode.jsonc (a "policies" value set in any tier is never loosened).`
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
