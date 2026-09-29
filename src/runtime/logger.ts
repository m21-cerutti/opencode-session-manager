/**
 * Levelled logging for the plugin (N5/N6).
 *
 * Sink decision is settled (TODO.md N-B, "do not re-litigate"):
 *
 * - PRIMARY: `client.app.log(...)` from the plugin's SDK client. Entries land
 *   in OpenCode's own `~/.local/share/opencode/log/opencode.log` and honour
 *   `--log-level` / `--print-logs`. The plugin API itself provides no logger,
 *   and plugin `console.*` output is not captured by OpenCode at all.
 * - FALLBACK: `process.stderr`, used ONLY when no client has been supplied
 *   (module init before plugin input, and tests). Never stdout — stdout is the
 *   tool-result channel.
 * - OPTIONAL: an append-only file sink when `logFile` is configured.
 *
 * Logging must never break a tool: the primary sink is fire-and-forget and all
 * sinks swallow their own errors.
 *
 * Never log transcript bodies, credentials or file contents. Every value is
 * truncated to MAX_VALUE_LENGTH characters.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { parse as parseJsonc } from "jsonc-parser";

export const SERVICE = "session-manager";
export const MAX_VALUE_LENGTH = 200;

export type LogLevel = "error" | "warn" | "info" | "debug";

/** Lower number = more severe. A message is emitted when its rank <= threshold. */
const LEVEL_RANK: Record<LogLevel, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

const DEFAULT_LEVEL: LogLevel = "info";
const CONFIG_FILENAME = "session-manager.jsonc";
const ENV_LEVEL = "SESSION_MANAGER_LOG_LEVEL";

/**
 * Minimal structural view of the SDK client — only what the logger uses.
 * Declared locally so the runtime never imports the SDK.
 */
export interface LogClient {
  app: {
    log: (options: {
      body: {
        service: string;
        level: LogLevel;
        message: string;
        extra?: Record<string, unknown>;
      };
    }) => Promise<unknown>;
  };
}

export interface LoggerOptions {
  client?: LogClient | null;
  level?: LogLevel;
  /** `true` enables the default path; a string sets an explicit path. */
  logFile?: string | boolean;
  /** Project directory used to locate `.opencode/session-manager.jsonc`. */
  directory?: string;
}

interface LoggerState {
  client: LogClient | null;
  level: LogLevel;
  logFile: string | null;
}

const state: LoggerState = {
  client: null,
  level: DEFAULT_LEVEL,
  logFile: null,
};

function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === "string" && value in LEVEL_RANK;
}

function defaultLogFilePath(): string {
  return join(homedir(), ".local", "share", "opencode", "log", `${SERVICE}.log`);
}

/**
 * Read `<directory>/.opencode/session-manager.jsonc`.
 * A missing or malformed file is not an error — it just yields no settings.
 */
export function readLoggerConfig(directory: string): {
  logLevel?: LogLevel;
  logFile?: string | boolean;
} {
  const path = join(directory, ".opencode", CONFIG_FILENAME);
  if (!existsSync(path)) {
    return {};
  }

  try {
    const parsed = parseJsonc(readFileSync(path, "utf8")) as
      | { logLevel?: unknown; logFile?: unknown }
      | undefined;

    if (!parsed || typeof parsed !== "object") {
      return {};
    }

    const result: { logLevel?: LogLevel; logFile?: string | boolean } = {};
    if (isLogLevel(parsed.logLevel)) {
      result.logLevel = parsed.logLevel;
    }
    if (typeof parsed.logFile === "string" || typeof parsed.logFile === "boolean") {
      result.logFile = parsed.logFile;
    }
    return result;
  } catch {
    return {};
  }
}

/**
 * Configure the logger. Level precedence, strongest first:
 * `SESSION_MANAGER_LOG_LEVEL` env > explicit `level` option >
 * `.opencode/session-manager.jsonc` > "info".
 */
export function configureLogger(options: LoggerOptions = {}): LoggerState {
  const fromFile = options.directory ? readLoggerConfig(options.directory) : {};

  if (options.client !== undefined) {
    state.client = options.client;
  }

  const fromEnv = process.env[ENV_LEVEL];
  state.level = isLogLevel(fromEnv)
    ? fromEnv
    : (options.level ?? fromFile.logLevel ?? DEFAULT_LEVEL);

  const logFile = options.logFile ?? fromFile.logFile;
  if (logFile === true) {
    state.logFile = defaultLogFilePath();
  } else if (typeof logFile === "string" && logFile.length > 0) {
    state.logFile = logFile;
  } else {
    state.logFile = null;
  }

  return { ...state };
}

/** Attach the SDK client once plugin input is available. */
export function setLogClient(client: LogClient | null): void {
  state.client = client;
}

/**
 * `readLoggerConfig` results, cached per `directory` so a chatty session
 * does not re-parse `session-manager.jsonc` on every tool call.
 */
const directoryConfigCache = new Map<string, { logLevel?: LogLevel; logFile?: string | boolean }>();

/**
 * Re-apply `level`/`logFile` from the CALLING tool invocation's own
 * directory (`ToolContext.directory`), per call (Defect D: `configureLogger`
 * was only ever called once, at plugin init, with the Desktop server's
 * launch directory — every tool call after that read the launch project's
 * log level instead of its own).
 *
 * The client is left untouched: it is registered once via `setLogClient` at
 * plugin init and does not vary per project. Level precedence is the same as
 * `configureLogger`: `SESSION_MANAGER_LOG_LEVEL` env > this directory's
 * `.opencode/session-manager.jsonc` > "info".
 */
export function configureLoggerForDirectory(directory: string): void {
  let fromFile = directoryConfigCache.get(directory);
  if (fromFile === undefined) {
    fromFile = readLoggerConfig(directory);
    directoryConfigCache.set(directory, fromFile);
  }

  const fromEnv = process.env[ENV_LEVEL];
  state.level = isLogLevel(fromEnv) ? fromEnv : (fromFile.logLevel ?? DEFAULT_LEVEL);

  const logFile = fromFile.logFile;
  if (logFile === true) {
    state.logFile = defaultLogFilePath();
  } else if (typeof logFile === "string" && logFile.length > 0) {
    state.logFile = logFile;
  } else {
    state.logFile = null;
  }
}

export function getLogLevel(): LogLevel {
  return state.level;
}

export function getLogFilePath(): string | null {
  return state.logFile;
}

/** Reset to defaults. Test helper. */
export function resetLogger(): void {
  state.client = null;
  state.level = DEFAULT_LEVEL;
  state.logFile = null;
  directoryConfigCache.clear();
}

export function truncate(value: unknown, max: number = MAX_VALUE_LENGTH): string {
  let text: string;
  if (typeof value === "string") {
    text = value;
  } else {
    try {
      text = JSON.stringify(value) ?? String(value);
    } catch {
      text = String(value);
    }
  }

  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function truncateExtra(
  extra: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!extra) {
    return undefined;
  }

  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(extra)) {
    result[key] =
      typeof value === "number" || typeof value === "boolean" ? value : truncate(value);
  }
  return result;
}

function formatLine(level: LogLevel, message: string, extra?: Record<string, unknown>): string {
  const pairs = extra
    ? Object.entries(extra)
        .map(([key, value]) => ` ${key}=${JSON.stringify(value)}`)
        .join("")
    : "";
  return `${new Date().toISOString()} [${SERVICE}] ${level} ${message}${pairs}\n`;
}

function writeFileSink(line: string): void {
  if (!state.logFile) {
    return;
  }

  try {
    mkdirSync(dirname(state.logFile), { recursive: true });
    appendFileSync(state.logFile, line, "utf8");
  } catch {
    // A broken log file must never break a tool.
  }
}

export function shouldLog(level: LogLevel): boolean {
  return LEVEL_RANK[level] <= LEVEL_RANK[state.level];
}

/**
 * Emit one log entry. Never throws, never awaits the network call.
 */
export function log(
  level: LogLevel,
  message: string,
  extra?: Record<string, unknown>
): void {
  if (!shouldLog(level)) {
    return;
  }

  const safeMessage = truncate(message);
  const safeExtra = truncateExtra(extra);

  if (state.client) {
    try {
      // Fire-and-forget: this is an HTTP call, never await it in a hot path.
      const pending = state.client.app.log({
        body: {
          service: SERVICE,
          level,
          message: safeMessage,
          ...(safeExtra ? { extra: safeExtra } : {}),
        },
      });
      if (pending && typeof pending.catch === "function") {
        pending.catch(() => {});
      }
    } catch {
      // Swallow synchronous client failures too.
    }
  } else {
    // No client yet: stderr only. stdout carries tool results.
    try {
      process.stderr.write(formatLine(level, safeMessage, safeExtra));
    } catch {
      // ignore
    }
  }

  writeFileSink(formatLine(level, safeMessage, safeExtra));
}

export const logError = (message: string, extra?: Record<string, unknown>): void =>
  log("error", message, extra);
export const logWarn = (message: string, extra?: Record<string, unknown>): void =>
  log("warn", message, extra);
export const logInfo = (message: string, extra?: Record<string, unknown>): void =>
  log("info", message, extra);
export const logDebug = (message: string, extra?: Record<string, unknown>): void =>
  log("debug", message, extra);
