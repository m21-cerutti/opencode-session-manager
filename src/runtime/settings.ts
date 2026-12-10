/**
 * Plugin settings: `session-manager.jsonc` (global + project), mirroring the
 * sibling opencode-git-worktree plugin's `worktree.jsonc` loader.
 *
 * Two optional locations, both loaded and merged (project wins per key):
 * - global:  `<HOME||USERPROFILE>/.config/opencode/session-manager.jsonc`
 * - project: `<directory>/.opencode/session-manager.jsonc`
 *
 * Exception, `crossProject`: only the GLOBAL file can grant (`enabled: true`,
 * `tools.<tool>: true`). The project file may only narrow (`false`); a `true`
 * there is ignored with a warning (ADR 0004 amendment 2026-10-20).
 *
 * Env vars are resolved at call time (not at module load) so tests can
 * redirect the global lookup by overriding HOME/USERPROFILE before calling
 * `loadSettings`.
 *
 * Missing files are fine (defaults apply). Unreadable or invalid JSONC is
 * logged as a warning and treated as `{}` for that file — fail-closed: a
 * broken config file must never widen access (crossProject.enabled defaults
 * to false).
 *
 * `logLevel` and `logFile` live in the same file but are not part of this
 * schema: logger.ts `readLoggerConfig` reads them itself, from the PROJECT
 * file only (`SESSION_MANAGER_LOG_LEVEL` env overrides the level). This
 * loader only lists them as known keys so they are not warned about.
 */

import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { parse as parseJsonc, printParseErrorCode, type ParseError } from "jsonc-parser";
import { z } from "zod";

import { logWarn } from "./logger";

const CONFIG_FILENAME = "session-manager.jsonc";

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

const handoffObjectSchema = z.object({
  maxHops: z.number().int().min(0).default(3),
});

const sessionManagerSettingsSchema = z.object({
  crossProject: crossProjectObjectSchema.default(() => ({
    enabled: false,
    tools: { ...DEFAULT_TOOL_FLAGS },
  })),
  export: exportObjectSchema.default(() => ({ directory: ".opencode/exports" })),
  handoff: handoffObjectSchema.default(() => ({ maxHops: 3 })),
});

export type SessionManagerSettings = z.infer<typeof sessionManagerSettingsSchema>;

// Known-key lists, derived from the schema shapes (never hand-maintained).
// `logLevel`/`logFile` are not part of this schema but live in the same file —
// logger.ts reads them directly (see readLoggerConfig), so they must not be
// reported as unknown here.
const TOP_LEVEL_KEYS = [...Object.keys(sessionManagerSettingsSchema.shape), "logLevel", "logFile"];
const CROSS_PROJECT_KEYS = Object.keys(crossProjectObjectSchema.shape);
const TOOLS_KEYS = Object.keys(toolsObjectSchema.shape);
const EXPORT_KEYS = Object.keys(exportObjectSchema.shape);
const HANDOFF_KEYS = Object.keys(handoffObjectSchema.shape);

const settingsCache = new Map<string, SessionManagerSettings>();

function resolveGlobalConfigPath(): string {
  return join(
    process.env.HOME || process.env.USERPROFILE || "~",
    ".config",
    "opencode",
    CONFIG_FILENAME
  );
}

function resolveProjectConfigPath(directory: string): string {
  return join(directory, ".opencode", CONFIG_FILENAME);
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

function extractObject(
  source: Record<string, unknown>,
  key: string
): Record<string, unknown> | undefined {
  const value = source[key];
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

/**
 * Read and JSONC-parse a config file. Missing file, unreadable file, invalid
 * syntax, or a non-object top-level value are all non-fatal: logged (except
 * "missing", which is normal) and treated as `{}`.
 */
function readJsoncFile(path: string, source: "global" | "project"): Record<string, unknown> {
  if (!existsSync(path)) {
    return {};
  }

  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    logWarn(`Failed to read ${source} session-manager config`, {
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
      logWarn(`Failed to parse ${source} session-manager config; using defaults`, {
        path,
        error: `${printParseErrorCode(first.error)} at offset ${first.offset}`,
      });
      return {};
    }
    if (parsed !== undefined && parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    logWarn(`Ignoring ${source} session-manager config: not a JSON object`, { path });
    return {};
  } catch (error) {
    logWarn(`Failed to parse ${source} session-manager config`, {
      path,
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

/**
 * Merge the tool flags. Only the GLOBAL file may grant (`true`); the project
 * file may only narrow (`false`). A project `true` is ignored and its key is
 * pushed onto `ignoredGrants` for the caller's warning (ADR 0004 amendment
 * 2026-10-20: a cloned repo must not grant itself cross-project access).
 */
function mergeToolsMaps(
  global: Record<string, unknown> | undefined,
  project: Record<string, unknown> | undefined,
  ignoredGrants: string[]
): Record<string, boolean> {
  const merged: Record<string, boolean> = {};
  for (const name of TOOL_NAMES) {
    if (typeof global?.[name] === "boolean") {
      merged[name] = global[name] as boolean;
    }
    if (project?.[name] === false) {
      merged[name] = false;
    } else if (project?.[name] === true) {
      ignoredGrants.push(`crossProject.tools.${name}`);
    }
  }
  return merged;
}

function mergeCrossProject(
  globalRaw: Record<string, unknown>,
  projectRaw: Record<string, unknown>,
  globalPath: string,
  projectPath: string
): Record<string, unknown> {
  const globalCrossProject = extractObject(globalRaw, "crossProject");
  const projectCrossProject = extractObject(projectRaw, "crossProject");

  if (globalCrossProject) {
    warnUnknownKeys(globalCrossProject, CROSS_PROJECT_KEYS, globalPath, "crossProject");
  }
  if (projectCrossProject) {
    warnUnknownKeys(projectCrossProject, CROSS_PROJECT_KEYS, projectPath, "crossProject");
  }

  const globalTools = globalCrossProject ? extractObject(globalCrossProject, "tools") : undefined;
  const projectTools = projectCrossProject
    ? extractObject(projectCrossProject, "tools")
    : undefined;

  if (globalTools) {
    warnUnknownKeys(globalTools, TOOLS_KEYS, globalPath, "crossProject.tools");
  }
  if (projectTools) {
    warnUnknownKeys(projectTools, TOOLS_KEYS, projectPath, "crossProject.tools");
  }

  const ignoredGrants: string[] = [];
  if (projectCrossProject?.enabled === true) {
    ignoredGrants.push("crossProject.enabled");
  }

  const merged: Record<string, unknown> = {
    tools: mergeToolsMaps(globalTools, projectTools, ignoredGrants),
  };

  // Global decides; the project file can only switch it off.
  if (typeof globalCrossProject?.enabled === "boolean") {
    merged.enabled = globalCrossProject.enabled;
  }
  if (projectCrossProject?.enabled === false) {
    merged.enabled = false;
  }

  if (ignoredGrants.length > 0) {
    logWarn(
      "Ignoring cross-project grants in the project session-manager config: cross-project access is only honored from the global file",
      { path: projectPath, keys: ignoredGrants.join(", "), global: globalPath }
    );
  }

  return merged;
}

function mergeExport(
  globalRaw: Record<string, unknown>,
  projectRaw: Record<string, unknown>,
  globalPath: string,
  projectPath: string
): Record<string, unknown> {
  const globalExport = extractObject(globalRaw, "export");
  const projectExport = extractObject(projectRaw, "export");

  if (globalExport) {
    warnUnknownKeys(globalExport, EXPORT_KEYS, globalPath, "export");
  }
  if (projectExport) {
    warnUnknownKeys(projectExport, EXPORT_KEYS, projectPath, "export");
  }

  const merged: Record<string, unknown> = {};
  if (typeof projectExport?.directory === "string") {
    merged.directory = projectExport.directory;
  } else if (typeof globalExport?.directory === "string") {
    merged.directory = globalExport.directory;
  }

  return merged;
}

function mergeHandoff(
  globalRaw: Record<string, unknown>,
  projectRaw: Record<string, unknown>,
  globalPath: string,
  projectPath: string
): Record<string, unknown> {
  const globalHandoff = extractObject(globalRaw, "handoff");
  const projectHandoff = extractObject(projectRaw, "handoff");

  if (globalHandoff) {
    warnUnknownKeys(globalHandoff, HANDOFF_KEYS, globalPath, "handoff");
  }
  if (projectHandoff) {
    warnUnknownKeys(projectHandoff, HANDOFF_KEYS, projectPath, "handoff");
  }

  const merged: Record<string, unknown> = {};
  if (typeof projectHandoff?.maxHops === "number") {
    merged.maxHops = projectHandoff.maxHops;
  } else if (typeof globalHandoff?.maxHops === "number") {
    merged.maxHops = globalHandoff.maxHops;
  }

  return merged;
}

/**
 * Load session-manager settings for a project directory: global config,
 * project config, merged (project wins per key, except that cross-project
 * grants come from the global file only), validated against the zod
 * schema with defaults applied for anything absent. Result is cached per
 * `directory`; call `resetSettingsCache()` to force a reload (tests only).
 */
export function loadSettings(directory: string): SessionManagerSettings {
  const cached = settingsCache.get(directory);
  if (cached) {
    return cached;
  }

  const globalPath = resolveGlobalConfigPath();
  const projectPath = resolveProjectConfigPath(directory);

  const globalRaw = readJsoncFile(globalPath, "global");
  const projectRaw = readJsoncFile(projectPath, "project");

  warnUnknownKeys(globalRaw, TOP_LEVEL_KEYS, globalPath, "session-manager");
  warnUnknownKeys(projectRaw, TOP_LEVEL_KEYS, projectPath, "session-manager");

  const merged = {
    crossProject: mergeCrossProject(globalRaw, projectRaw, globalPath, projectPath),
    export: mergeExport(globalRaw, projectRaw, globalPath, projectPath),
    handoff: mergeHandoff(globalRaw, projectRaw, globalPath, projectPath),
  };

  let settings: SessionManagerSettings;
  try {
    settings = sessionManagerSettingsSchema.parse(merged);
  } catch (error) {
    // Fail-closed: a merged config that somehow still fails validation must
    // never widen access. Fall back to full schema defaults.
    logWarn("Invalid session-manager settings after merge; using defaults", {
      globalPath,
      projectPath,
      error: error instanceof Error ? error.message : String(error),
    });
    settings = sessionManagerSettingsSchema.parse({});
  }

  settingsCache.set(directory, settings);
  return settings;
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
    `and "crossProject.tools.${toolName}" in the global ~/.config/opencode/session-manager.jsonc ` +
    `(a project .opencode/session-manager.jsonc can only narrow cross-project access, never grant it).`
  );
}

/** Resolve `settings.export.directory` to an absolute path. */
export function resolveExportDirectory(
  settings: SessionManagerSettings,
  projectDirectory: string
): string {
  return isAbsolute(settings.export.directory)
    ? settings.export.directory
    : join(projectDirectory, settings.export.directory);
}
