/**
 * Logger tests (N7).
 *
 * Covers the sink contract fixed in TODO.md N-B:
 * - primary sink is `client.app.log` with the documented body shape
 * - a failing log never breaks the caller
 * - level filtering, env-over-config precedence, value truncation
 * - optional file sink appends
 * - with no client, output goes to stderr and never to stdout
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MAX_VALUE_LENGTH,
  SERVICE,
  configureLogger,
  getLogLevel,
  log,
  logDebug,
  logError,
  logInfo,
  readLoggerConfig,
  resetLogger,
  setLogClient,
  shouldLog,
  truncate,
  type LogClient,
} from "../../src/runtime/logger";

function makeClient() {
  const calls: Array<{ body: Record<string, unknown> }> = [];
  const client = {
    app: {
      log: vi.fn(async (options: { body: Record<string, unknown> }) => {
        calls.push(options);
        return {};
      }),
    },
  };
  return { client: client as unknown as LogClient, calls, spy: client.app.log };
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

  describe("primary sink (client.app.log)", () => {
    it("sends service, level and message in the documented body shape", () => {
      const { client, calls, spy } = makeClient();
      configureLogger({ client, level: "info" });

      logInfo("database ready", { driver: "better-sqlite3" });

      expect(spy).toHaveBeenCalledTimes(1);
      expect(calls[0]).toEqual({
        body: {
          service: SERVICE,
          level: "info",
          message: "database ready",
          extra: { driver: "better-sqlite3" },
        },
      });
    });

    it("omits extra when none is supplied", () => {
      const { client, calls } = makeClient();
      configureLogger({ client });

      logInfo("no extras");

      expect(calls[0].body).not.toHaveProperty("extra");
    });

    it("uses the requested level for each helper", () => {
      const { client, calls } = makeClient();
      configureLogger({ client, level: "debug" });

      logError("boom");
      logInfo("fyi");
      logDebug("details");

      expect(calls.map((c) => c.body.level)).toEqual(["error", "info", "debug"]);
    });

    it("does not throw when app.log rejects", async () => {
      const client = {
        app: { log: vi.fn(() => Promise.reject(new Error("server down"))) },
      } as unknown as LogClient;
      configureLogger({ client });

      expect(() => logInfo("still fine")).not.toThrow();

      // Let the rejection settle: an unhandled rejection would fail the run.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    it("does not throw when app.log throws synchronously", () => {
      const client = {
        app: {
          log: vi.fn(() => {
            throw new Error("sync boom");
          }),
        },
      } as unknown as LogClient;
      configureLogger({ client });

      expect(() => logInfo("still fine")).not.toThrow();
    });
  });

  describe("level filtering", () => {
    it("suppresses debug at the default info level", () => {
      const { client, spy } = makeClient();
      configureLogger({ client });

      expect(getLogLevel()).toBe("info");
      expect(shouldLog("debug")).toBe(false);

      logDebug("should not appear");
      expect(spy).not.toHaveBeenCalled();

      logInfo("should appear");
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it("suppresses everything below error at the error level", () => {
      const { client, spy } = makeClient();
      configureLogger({ client, level: "error" });

      logInfo("nope");
      logDebug("nope");
      expect(spy).not.toHaveBeenCalled();

      logError("yes");
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it("emits debug once the level allows it", () => {
      const { client, spy } = makeClient();
      configureLogger({ client, level: "debug" });

      logDebug("verbose");
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  describe("configuration", () => {
    it("reads logLevel and logFile from .opencode/session-manager.jsonc", () => {
      const dir = makeTempDir();
      mkdirSync(join(dir, ".opencode"), { recursive: true });
      writeFileSync(
        join(dir, ".opencode", "session-manager.jsonc"),
        `{
          // comments are allowed
          "logLevel": "debug",
          "logFile": true
        }`,
        "utf8"
      );

      expect(readLoggerConfig(dir)).toEqual({ logLevel: "debug", logFile: true });

      configureLogger({ directory: dir });
      expect(getLogLevel()).toBe("debug");
    });

    it("returns nothing for a missing or malformed config file", () => {
      const dir = makeTempDir();
      expect(readLoggerConfig(dir)).toEqual({});

      mkdirSync(join(dir, ".opencode"), { recursive: true });
      writeFileSync(join(dir, ".opencode", "session-manager.jsonc"), "{ not json", "utf8");
      expect(readLoggerConfig(dir)).toEqual({});
    });

    it("ignores an unknown level in the config file", () => {
      const dir = makeTempDir();
      mkdirSync(join(dir, ".opencode"), { recursive: true });
      writeFileSync(
        join(dir, ".opencode", "session-manager.jsonc"),
        `{ "logLevel": "verbose" }`,
        "utf8"
      );

      expect(readLoggerConfig(dir)).toEqual({});
      configureLogger({ directory: dir });
      expect(getLogLevel()).toBe("info");
    });

    it("lets the env override beat the config file", () => {
      const dir = makeTempDir();
      mkdirSync(join(dir, ".opencode"), { recursive: true });
      writeFileSync(
        join(dir, ".opencode", "session-manager.jsonc"),
        `{ "logLevel": "error" }`,
        "utf8"
      );

      process.env.SESSION_MANAGER_LOG_LEVEL = "debug";
      configureLogger({ directory: dir, level: "warn" });

      expect(getLogLevel()).toBe("debug");
    });

    it("attaches a client after configuration", () => {
      const { client, spy } = makeClient();
      configureLogger({ level: "info" });
      setLogClient(client);

      logInfo("late client");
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
      const { client, calls } = makeClient();
      configureLogger({ client });

      const long = "y".repeat(500);
      logInfo(long, { path: long, count: 42, ok: true });

      const body = calls[0].body as {
        message: string;
        extra: Record<string, unknown>;
      };

      expect(body.message.length).toBe(MAX_VALUE_LENGTH + 1);
      expect(String(body.extra.path).length).toBe(MAX_VALUE_LENGTH + 1);
      // Numbers and booleans keep their type — they cannot leak a transcript.
      expect(body.extra.count).toBe(42);
      expect(body.extra.ok).toBe(true);
    });
  });

  describe("file sink", () => {
    it("appends one line per entry", () => {
      const dir = makeTempDir();
      const logFile = join(dir, "nested", "session-manager.log");
      const { client } = makeClient();
      configureLogger({ client, level: "info", logFile });

      logInfo("first");
      logInfo("second");

      expect(existsSync(logFile)).toBe(true);
      const lines = readFileSync(logFile, "utf8").trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain(`[${SERVICE}] info first`);
      expect(lines[1]).toContain("second");
    });

    it("stays off unless configured", () => {
      const { client } = makeClient();
      configureLogger({ client });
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

  describe("no-client fallback", () => {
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

    it("does not use stderr once a client is attached", () => {
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const { client, spy } = makeClient();
      configureLogger({ client });

      logInfo("via client");

      expect(spy).toHaveBeenCalledTimes(1);
      expect(stderr).not.toHaveBeenCalled();
    });
  });

  describe("log()", () => {
    it("accepts an explicit level", () => {
      const { client, calls } = makeClient();
      configureLogger({ client, level: "debug" });

      log("warn", "careful");

      expect(calls[0].body.level).toBe("warn");
    });
  });
});
