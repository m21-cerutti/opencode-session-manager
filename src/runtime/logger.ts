/**
 * Levelled logging for the plugin (N5/N6, V2 port).
 *
 * Sinks:
 *
 * - PRIMARY: a `LogSink` set by the plugin at setup. The V2 plugin context has
 *   no `client.app.log` equivalent, so the plugin installs `createFileSink`:
 *   JSON lines in `~/.local/share/opencode/log/session-manager.log` (or the
 *   project `logFile` path when it is a string).
 * - FALLBACK: `process.stderr`, used ONLY when no sink has been supplied
 *   (module init before plugin setup, and tests). Never stdout.
 * - OPTIONAL: an append-only text file sink when `logFile` is configured and
 *   differs from the primary sink's own file.
 *
 * Logging must never break a tool: all sinks swallow their own errors.
 *
 * Never log transcript bodies, credentials or file contents. Every value is
 * truncated to MAX_VALUE_LENGTH characters.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { parse as parseJsonc } from "jsonc-parser";

export const SERVICE = "session-manager";
export const MAX_VALUE_LENGTH = 200;

export type LogLevel = "error" | "warn" | "info" | "debug";

/** One log entry as handed to a `LogSink` (message and extras already truncated). */
export interface LogEntry {
  service: string;
  level: LogLevel;
  message: string;
  extra?: Record<string, unknown>;
}

/** Primary sink. Must not throw; `log()` swallows it anyway. */
export type LogSink = ((entry: LogEntry) => void) & { readonly filePath?: string };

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

export interface LoggerOptions {
  sink?: LogSink | null;
  level?: LogLevel;
  /** `true` enables the default path; a string sets an explicit path. */
  logFile?: string | boolean;
  /** Project directory used to locate `.opencode/session-manager.jsonc`. */
  directory?: string;
}

interface LoggerState {
  sink: LogSink | null;
  level: LogLevel;
  logFile: string | null;
}

const state: LoggerState = {
  sink: null,
  level: DEFAULT_LEVEL,
  logFile: null,
};

function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === "string" && value in LEVEL_RANK;
}

export function defaultLogFilePath(): string {
  return join(homedir(), ".local", "share", "opencode", "log", `${SERVICE}.log`);
}

/**
 * A primary sink appending one JSON object per line to `path`
 * (`{time, service, level, message, extra?}`). Never throws.
 */
export function createFileSink(path: string): LogSink {
  const sink = (entry: LogEntry): void => {
    try {
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`, "utf8");
    } catch {
      // A broken log file must never break a tool.
    }
  };
  return Object.assign(sink, { filePath: path });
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

  if (options.sink !== undefined) {
    state.sink = options.sink;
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

/** Attach the primary sink once the plugin is set up. */
export function setLogSink(sink: LogSink | null): void {
  state.sink = sink;
}

export function getLogLevel(): LogLevel {
  return state.level;
}

export function getLogFilePath(): string | null {
  return state.logFile;
}

/** Reset to defaults. Test helper. */
export function resetLogger(): void {
  state.sink = null;
  state.level = DEFAULT_LEVEL;
  state.logFile = null;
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
  // The primary sink already writes this file: never log every line twice.
  if (state.sink?.filePath && resolve(state.sink.filePath) === resolve(state.logFile)) {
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
 * Emit one log entry. Never throws.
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

  if (state.sink) {
    try {
      state.sink({
        service: SERVICE,
        level,
        message: safeMessage,
        ...(safeExtra ? { extra: safeExtra } : {}),
      });
    } catch {
      // Swallow sink failures.
    }
  } else {
    // No sink yet: stderr only. stdout is never used.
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
