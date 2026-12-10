/**
 * Logger tests (N7, V2 port).
 *
 * Covers the sink contract:
 * - the primary sink receives `{service, level, message, extra?}`
 * - a failing sink never breaks the caller
 * - level filtering, env-over-config precedence, value truncation
 * - `createFileSink` writes JSON lines; the optional text file sink appends
 *   and never duplicates the primary sink's own file
 * - with no sink, output goes to stderr and never to stdout
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MAX_VALUE_LENGTH,
  SERVICE,
  configureLogger,
  createFileSink,
  getLogLevel,
  log,
  logDebug,
  logError,
  logInfo,
  readLoggerConfig,
  resetLogger,
  setLogSink,
  shouldLog,
  truncate,
  type LogEntry,
  type LogSink,
} from "../../src/runtime/logger";
import { setAdminConfigDirForTests } from "../../src/runtime/settings";

function makeSink() {
  const calls: LogEntry[] = [];
  const spy = vi.fn((entry: LogEntry) => {
    calls.push(entry);
  });
  return { sink: spy as unknown as LogSink, calls, spy };
}

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "session-manager-logger-"));
}

describe("logger", () => {
  const envBackup = process.env.SESSION_MANAGER_LOG_LEVEL;

  beforeEach(() => {
    delete process.env.SESSION_MANAGER_LOG_LEVEL;
    resetLogger();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetLogger();
    if (envBackup === undefined) {
      delete process.env.SESSION_MANAGER_LOG_LEVEL;
    } else {
      process.env.SESSION_MANAGER_LOG_LEVEL = envBackup;
    }
  });

  describe("primary sink", () => {
    it("receives service, level and message", () => {
      const { sink, calls, spy } = makeSink();
      configureLogger({ sink, level: "info" });

      logInfo("plugin ready", { tools: 10 });

      expect(spy).toHaveBeenCalledTimes(1);
      expect(calls[0]).toEqual({
        service: SERVICE,
        level: "info",
        message: "plugin ready",
        extra: { tools: 10 },
      });
    });

    it("omits extra when none is supplied", () => {
      const { sink, calls } = makeSink();
      configureLogger({ sink });

      logInfo("no extras");

      expect(calls[0]).not.toHaveProperty("extra");
    });

    it("uses the requested level for each helper", () => {
      const { sink, calls } = makeSink();
      configureLogger({ sink, level: "debug" });

      logError("boom");
      logInfo("fyi");
      logDebug("details");

      expect(calls.map((c) => c.level)).toEqual(["error", "info", "debug"]);
    });

    it("does not throw when the sink throws", () => {
      const sink = vi.fn(() => {
        throw new Error("sink boom");
      }) as unknown as LogSink;
      configureLogger({ sink });

      expect(() => logInfo("still fine")).not.toThrow();
    });
  });

  describe("level filtering", () => {
    it("suppresses debug at the default info level", () => {
      const { sink, spy } = makeSink();
      configureLogger({ sink });

      expect(getLogLevel()).toBe("info");
      expect(shouldLog("debug")).toBe(false);

      logDebug("should not appear");
      expect(spy).not.toHaveBeenCalled();

      logInfo("should appear");
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it("suppresses everything below error at the error level", () => {
      const { sink, spy } = makeSink();
      configureLogger({ sink, level: "error" });

      logInfo("nope");
      logDebug("nope");
      expect(spy).not.toHaveBeenCalled();

      logError("yes");
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it("emits debug once the level allows it", () => {
      const { sink, spy } = makeSink();
      configureLogger({ sink, level: "debug" });

      logDebug("verbose");
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  describe("configuration", () => {
    // The global `~/.config/opencode/opencode.jsonc` is read too: point the
    // home directory at a throwaway dir so the real machine config never leaks in.
    const homeBackup = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    let home: string;

    beforeEach(() => {
      home = makeTempDir();
      process.env.HOME = home;
      process.env.USERPROFILE = home;
      // The admin (managed) tier is read too: switch it off so the real
      // %ProgramData%\opencode (or /etc/opencode) never leaks in. Admin cases
      // below inject a temp directory instead.
      setAdminConfigDirForTests(null);
    });

    afterEach(() => {
      process.env.HOME = homeBackup.HOME;
      process.env.USERPROFILE = homeBackup.USERPROFILE;
      // Restore the platform admin directory (the seam is module state).
      setAdminConfigDirForTests(undefined);
    });

    /** `opencode.jsonc` text with `options` as this plugin's `plugins[].options`. */
    function pluginConfig(options: string): string {
      return `{
        // comments are allowed
        "plugins": [{ "package": "opencode-session-manager", "options": ${options} }]
      }`;
    }

    function writeProjectConfig(dir: string, content: string): void {
      mkdirSync(join(dir, ".opencode"), { recursive: true });
      writeFileSync(join(dir, ".opencode", "opencode.jsonc"), content, "utf8");
    }

    it("reads logLevel and logFile from .opencode/opencode.jsonc plugin options", () => {
      const dir = makeTempDir();
      writeProjectConfig(
        dir,
        pluginConfig(`{
          "logLevel": "warn",
          "logFile": true
        }`)
      );

      expect(readLoggerConfig(dir)).toEqual({ logLevel: "warn", logFile: true });

      configureLogger({ directory: dir });
      expect(getLogLevel()).toBe("warn");
    });

    it("clamps a flat project logLevel more verbose than the baseline to info (tighten-only)", () => {
      const dir = makeTempDir();
      writeProjectConfig(dir, pluginConfig(`{ "logLevel": "debug", "logFile": true }`));

      // No global level: baseline is the default "info", so debug is clamped.
      // A4: the clamped level is reported as `info` (the logger baseline); it
      // used to be omitted (`{ logFile: true }`).
      expect(readLoggerConfig(dir)).toEqual({ logLevel: "info", logFile: true });
      configureLogger({ directory: dir });
      expect(getLogLevel()).toBe("info");
    });

    it("lets a project permissions logLevel be more verbose than the baseline (project permissions override)", () => {
      // A4: only the flat key and the policies section are tighten-only.
      const dir = makeTempDir();
      writeProjectConfig(dir, pluginConfig(`{ "permissions": { "logLevel": "debug" } }`));

      expect(readLoggerConfig(dir)).toEqual({ logLevel: "debug" });
      configureLogger({ directory: dir });
      expect(getLogLevel()).toBe("debug");
    });

    it("a global policies logLevel floor beats a more verbose project permissions level", () => {
      const globalDir = join(home, ".config", "opencode");
      mkdirSync(globalDir, { recursive: true });
      writeFileSync(join(globalDir, "opencode.jsonc"), pluginConfig(`{ "policies": { "logLevel": "warn" } }`), "utf8");
      const dir = makeTempDir();
      writeProjectConfig(dir, pluginConfig(`{ "permissions": { "logLevel": "debug" } }`));

      expect(readLoggerConfig(dir)).toEqual({ logLevel: "warn" });
      configureLogger({ directory: dir });
      expect(getLogLevel()).toBe("warn");
    });

    it("an admin policies logLevel floor reaches the logger (injected admin directory)", () => {
      const adminDir = makeTempDir();
      writeFileSync(join(adminDir, "opencode.jsonc"), pluginConfig(`{ "policies": { "logLevel": "error" } }`), "utf8");
      setAdminConfigDirForTests(adminDir);
      const dir = makeTempDir();
      writeProjectConfig(dir, pluginConfig(`{ "permissions": { "logLevel": "debug" } }`));

      expect(readLoggerConfig(dir)).toEqual({ logLevel: "error" });
      configureLogger({ directory: dir });
      expect(getLogLevel()).toBe("error");
    });

    it("reads logLevel and logFile from the GLOBAL opencode.jsonc too", () => {
      const globalDir = join(home, ".config", "opencode");
      mkdirSync(globalDir, { recursive: true });
      writeFileSync(join(globalDir, "opencode.jsonc"), pluginConfig(`{ "logLevel": "warn" }`), "utf8");
      const dir = makeTempDir();

      expect(readLoggerConfig(dir)).toEqual({ logLevel: "warn" });
      configureLogger({ directory: dir });
      expect(getLogLevel()).toBe("warn");
    });

    it("returns nothing for a missing or malformed config file", () => {
      const dir = makeTempDir();
      expect(readLoggerConfig(dir)).toEqual({});

      writeProjectConfig(dir, `{ "plugins": [{ "package": "opencode-session-manager", "options": { "logLevel": "debug" } }`);
      expect(readLoggerConfig(dir)).toEqual({});
    });

    it("ignores the legacy session-manager.jsonc", () => {
      const dir = makeTempDir();
      mkdirSync(join(dir, ".opencode"), { recursive: true });
      writeFileSync(join(dir, ".opencode", "session-manager.jsonc"), `{ "logLevel": "debug" }`, "utf8");

      expect(readLoggerConfig(dir)).toEqual({});
    });

    // A4: an unknown level in a PROJECT file used to be ignored (default info).
    // A flat project key is a policy and an invalid policy value fails closed
    // to the strictest level, `error`.
    it("fails closed to error on an unknown level in a flat project key", () => {
      const dir = makeTempDir();
      writeProjectConfig(dir, pluginConfig(`{ "logLevel": "verbose" }`));

      expect(readLoggerConfig(dir)).toEqual({ logLevel: "error" });
      configureLogger({ directory: dir });
      expect(getLogLevel()).toBe("error");
    });

    it("ignores an unknown level in a project permissions section (default info)", () => {
      const dir = makeTempDir();
      writeProjectConfig(dir, pluginConfig(`{ "permissions": { "logLevel": "verbose" } }`));

      expect(readLoggerConfig(dir)).toEqual({});
      configureLogger({ directory: dir });
      expect(getLogLevel()).toBe("info");
    });

    it("ignores an unknown level in the GLOBAL file (flat key = permissions; default info)", () => {
      const globalDir = join(home, ".config", "opencode");
      mkdirSync(globalDir, { recursive: true });
      writeFileSync(join(globalDir, "opencode.jsonc"), pluginConfig(`{ "logLevel": "verbose" }`), "utf8");
      const dir = makeTempDir();

      expect(readLoggerConfig(dir)).toEqual({});
      configureLogger({ directory: dir });
      expect(getLogLevel()).toBe("info");
    });

    it("an unknown level in a policies section fails closed to error", () => {
      const dir = makeTempDir();
      writeProjectConfig(dir, pluginConfig(`{ "policies": { "logLevel": "verbose" } }`));

      expect(readLoggerConfig(dir)).toEqual({ logLevel: "error" });
    });

    it("lets the env override beat the config file", () => {
      const dir = makeTempDir();
      writeProjectConfig(dir, pluginConfig(`{ "logLevel": "error" }`));

      process.env.SESSION_MANAGER_LOG_LEVEL = "debug";
      configureLogger({ directory: dir, level: "warn" });

      expect(getLogLevel()).toBe("debug");
    });

    it("lets an explicit level option beat the config file", () => {
      const dir = makeTempDir();
      writeProjectConfig(dir, pluginConfig(`{ "logLevel": "error" }`));

      configureLogger({ directory: dir, level: "warn" });

      expect(getLogLevel()).toBe("warn");
    });

    it("attaches a sink after configuration", () => {
      const { sink, spy } = makeSink();
      configureLogger({ level: "info" });
      setLogSink(sink);

      logInfo("late sink");
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  describe("truncation", () => {
    it("caps values at MAX_VALUE_LENGTH characters", () => {
      const long = "x".repeat(MAX_VALUE_LENGTH + 50);
      const result = truncate(long);

      expect(result.length).toBe(MAX_VALUE_LENGTH + 1); // + ellipsis
      expect(result.endsWith("…")).toBe(true);
    });

    it("leaves short values untouched", () => {
      expect(truncate("short")).toBe("short");
    });

    it("truncates the message and string extras before sending them", () => {
      const { sink, calls } = makeSink();
      configureLogger({ sink });

      const long = "y".repeat(500);
      logInfo(long, { path: long, count: 42, ok: true });

      const entry = calls[0] as LogEntry & { extra: Record<string, unknown> };

      expect(entry.message.length).toBe(MAX_VALUE_LENGTH + 1);
      expect(String(entry.extra.path).length).toBe(MAX_VALUE_LENGTH + 1);
      // Numbers and booleans keep their type — they cannot leak a transcript.
      expect(entry.extra.count).toBe(42);
      expect(entry.extra.ok).toBe(true);
    });
  });

  describe("createFileSink (primary V2 sink)", () => {
    it("writes one JSON object per line", () => {
      const dir = makeTempDir();
      const path = join(dir, "nested", "session-manager.log");
      configureLogger({ sink: createFileSink(path), level: "info" });

      logInfo("first", { n: 1 });
      logInfo("second");

      const lines = readFileSync(path, "utf8").trim().split("\n");
      expect(lines).toHaveLength(2);
      const first = JSON.parse(lines[0]);
      expect(first).toMatchObject({ service: SERVICE, level: "info", message: "first", extra: { n: 1 } });
      expect(typeof first.time).toBe("string");
    });

    it("is not duplicated by the text file sink when both name the same file", () => {
      const dir = makeTempDir();
      const path = join(dir, "session-manager.log");
      configureLogger({ sink: createFileSink(path), level: "info", logFile: path });

      logInfo("once");

      expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(1);
    });
  });

  describe("text file sink", () => {
    it("appends one line per entry", () => {
      const dir = makeTempDir();
      const logFile = join(dir, "nested", "session-manager.log");
      const { sink } = makeSink();
      configureLogger({ sink, level: "info", logFile });

      logInfo("first");
      logInfo("second");

      expect(existsSync(logFile)).toBe(true);
      const lines = readFileSync(logFile, "utf8").trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain(`[${SERVICE}] info first`);
      expect(lines[1]).toContain("second");
    });

    it("stays off unless configured", () => {
      const { sink } = makeSink();
      configureLogger({ sink });
      expect(() => logInfo("no file")).not.toThrow();
    });

    it("does not write suppressed levels", () => {
      const dir = makeTempDir();
      const logFile = join(dir, "session-manager.log");
      configureLogger({ level: "error", logFile });

      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      logDebug("suppressed");

      expect(existsSync(logFile)).toBe(false);
    });
  });

  describe("no-sink fallback", () => {
    it("writes to stderr and never to stdout", () => {
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

      configureLogger({ level: "info" });
      logInfo("fallback line", { path: "/tmp/db" });

      expect(stdout).not.toHaveBeenCalled();
      expect(stderr).toHaveBeenCalledTimes(1);

      const line = String(stderr.mock.calls[0][0]);
      expect(line).toContain(`[${SERVICE}] info fallback line`);
      expect(line).toContain('path="/tmp/db"');
      expect(line.endsWith("\n")).toBe(true);
    });

    it("does not use stderr once a sink is attached", () => {
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const { sink, spy } = makeSink();
      configureLogger({ sink });

      logInfo("via sink");

      expect(spy).toHaveBeenCalledTimes(1);
      expect(stderr).not.toHaveBeenCalled();
    });
  });

  describe("log()", () => {
    it("accepts an explicit level", () => {
      const { sink, calls } = makeSink();
      configureLogger({ sink, level: "debug" });

      log("warn", "careful");

      expect(calls[0].level).toBe("warn");
    });
  });
});
