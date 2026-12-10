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
 * `logLevel`, `logFile`: the strongest tier that sets a valid value wins
 * (project over global). `loadLoggerSettings` keeps no provenance, so the
 * effective `logFile` is bounded by the plugin setup in src/plugin/index.ts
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
 *
 * The home directory is resolved at call time (not at module load) so tests
 * can redirect the global lookup by overriding HOME/USERPROFILE before calling
 * `loadSettings`.
 *
 * Missing files are fine (defaults apply). Unreadable or invalid JSONC is
 * logged as a warning and that WHOLE file is treated as `{}` — fail-closed: a
 * broken config file must never widen access (crossProject.enabled defaults
 * to false).
 *
 * `logLevel` and `logFile` are not part of the settings schema: logger.ts
 * `readLoggerConfig` gets them through `loadLoggerSettings` (same files, same
 * tiers; `SESSION_MANAGER_LOG_LEVEL` env overrides the level).
 */

import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { parse as parseJsonc, printParseErrorCode, type ParseError } from "jsonc-parser";
import { z } from "zod";

import { logWarn, type LogLevel } from "./logger";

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

const handoffObjectSchema = z.object({
  maxHops: z.number().int().min(0).default(DEFAULT_MAX_HOPS),
});

const sessionManagerSettingsSchema = z.object({
  crossProject: crossProjectObjectSchema.default(() => ({
    enabled: false,
    tools: { ...DEFAULT_TOOL_FLAGS },
  })),
  export: exportObjectSchema.default(() => ({ directory: ".opencode/exports" })),
  handoff: handoffObjectSchema.default(() => ({ maxHops: DEFAULT_MAX_HOPS })),
});

export type SessionManagerSettings = z.infer<typeof sessionManagerSettingsSchema>;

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

type ConfigSource = "global" | "project";

/** The plugin options read from ONE config file, with their provenance. */
interface ConfigTier {
  source: ConfigSource;
  path: string;
  options: Record<string, unknown>;
}

const settingsCache = new Map<string, SessionManagerSettings>();

/** `<dir>/opencode.jsonc` when it exists, else `<dir>/opencode.json`. */
function resolveConfigFile(dir: string): string {
  const jsonc = join(dir, "opencode.jsonc");
  return existsSync(jsonc) ? jsonc : join(dir, "opencode.json");
}

function resolveGlobalConfigPath(): string {
  return resolveConfigFile(join(homedir(), ".config", "opencode"));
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
 * `\\.\`). Touching one can open a network connection (SMB, NTLM leak).
 */
function isRemoteOrDevicePath(path: string): boolean {
  return /^[\\/]{2}/.test(path);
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
 */
function mergeHandoff(tiers: ConfigTier[]): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const tier of tiers) {
    const values = extractObject(tier.options, "handoff");
    if (!values) {
      continue;
    }
    warnUnknownKeys(values, HANDOFF_KEYS, tier.path, "handoff");
    const value = values.maxHops;
    if (value === undefined) {
      continue;
    }
    const parsed = handoffObjectSchema.shape.maxHops.safeParse(value);
    if (!parsed.success) {
      logWarn(`Ignoring handoff.maxHops in a ${tier.source} opencode config: not a non-negative integer`, {
        path: tier.path,
        maxHops: String(value),
      });
      continue;
    }
    if (tier.source === "global") {
      merged.maxHops = parsed.data;
      continue;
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
  return merged;
}

/**
 * Load session-manager settings for a project directory: the plugin options
 * of the global and project config files, merged with the tighten-only
 * ladder for project files (see the file header),
 * validated against the zod schema with defaults applied for anything
 * absent. Result is cached per `directory`; call `resetSettingsCache()` to
 * force a reload (tests only).
 */
export function loadSettings(directory: string): SessionManagerSettings {
  const cached = settingsCache.get(directory);
  if (cached) {
    return cached;
  }

  const tiers = readTiers(directory);
  for (const tier of tiers) {
    warnUnknownKeys(tier.options, TOP_LEVEL_KEYS, tier.path, "session-manager");
  }

  const merged = {
    crossProject: mergeCrossProject(tiers),
    export: mergeExport(tiers, directory),
    handoff: mergeHandoff(tiers),
  };

  // Every merge above validates per key and drops an invalid value with a
  // warning, so `merged` only holds schema-valid values: no project value
  // can trip the schema and reset a tighter global value (e.g. maxHops 0)
  // to a looser default.
  let settings: SessionManagerSettings;
  try {
    settings = sessionManagerSettingsSchema.parse(merged);
  } catch (error) {
    // Last resort, fail-closed: a merged config that somehow still fails
    // validation must never widen access. Fall back to full schema defaults
    // (crossProject disabled).
    logWarn("Invalid session-manager settings after merge; using defaults", {
      paths: tiers.map((tier) => tier.path).join(", "),
      error: error instanceof Error ? error.message : String(error),
    });
    settings = sessionManagerSettingsSchema.parse({});
  }

  settingsCache.set(directory, settings);
  return settings;
}

/**
 * `logLevel` and `logFile` from the same files and tiers as `loadSettings`:
 * per key, the strongest tier with a valid value wins; an invalid value is
 * ignored. Not cached (read once at plugin setup); unknown keys are warned
 * about by `loadSettings`, not here.
 */
export function loadLoggerSettings(directory: string): LoggerSettings {
  const result: LoggerSettings = {};
  for (const tier of readTiers(directory)) {
    const level = loggerOptionsSchema.shape.logLevel.safeParse(tier.options.logLevel);
    if (level.success) {
      result.logLevel = level.data;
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
