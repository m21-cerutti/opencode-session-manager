/**
 * Settings tests (Phase 2a) — `src/runtime/settings.ts`.
 *
 * Covers the loader contract:
 * - defaults when nothing is configured
 * - global-only, project-only, and merged (project wins per key, except
 *   cross-project grants: global only, the project file can only narrow)
 * - `crossProject.tools` merges key-by-key, never wholesale
 * - malformed / empty files are non-fatal and NEVER widen access
 * - unknown keys are warned about and ignored
 * - `isCrossProjectAllowed`, `resolveExportDirectory`, cache behaviour
 *
 * - sources (ADR 0010): `plugins[].options` of this package in the global
 *   and project `opencode.jsonc`, never the legacy `session-manager.jsonc`
 *
 * Isolation: the global config path is resolved from `os.homedir()`
 * (HOME/USERPROFILE) at call time, so every test redirects both env vars at a
 * throwaway temp dir. The real `~/.config/opencode/opencode.jsonc` is never
 * read (nor written).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { configureLogger, resetLogger, type LogEntry, type LogSink } from "../../src/runtime/logger";
import {
  assertNoLinksBelow,
  crossProjectDeniedMessage,
  getHandoffProvenance,
  isCrossProjectAllowed,
  isProjectSubdirectoryTrusted,
  isSafeLocalAbsolutePath,
  isWithinDirectory,
  isWithinProjectSubdirectory,
  loadGlobalHandoffSettings,
  loadLoggerSettings,
  loadSettings,
  pathLinksAreLocal,
  resetSettingsCache,
  resolveExportDirectory,
  type SessionManagerSettings,
} from "../../src/runtime/settings";

const DEFAULT_SETTINGS: SessionManagerSettings = {
  crossProject: {
    enabled: false,
    tools: {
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
    },
  },
  export: { directory: ".opencode/exports" },
  handoff: {
    maxHops: 3,
    send: { sameProject: "allow", otherProjects: "ask" },
    receive: { sameProject: "allow", otherProjects: "deny", allowList: [] },
    askTimeoutMs: 300000,
  },
};

describe("settings", () => {
  const envLevelBackup = process.env.SESSION_MANAGER_LOG_LEVEL;
  const tempDirs: string[] = [];

  let originalHome: string | undefined;
  let originalUserProfile: string | undefined;
  let homeDir: string;
  let warnings: string[];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  /**
   * An `opencode.jsonc` body with `options` (raw JSONC text, may be malformed)
   * as this plugin's `plugins[].options` entry.
   */
  function pluginConfig(options: string, pkg = "opencode-session-manager"): string {
    return `{
      "$schema": "https://opencode.ai/config.json",
      "model": "anthropic/claude-opus",
      "plugins": [
        { "package": "some-other-plugin", "options": { "crossProject": { "enabled": true } } },
        { "package": ${JSON.stringify(pkg)}, "options": ${options} }
      ]
    }`;
  }

  function globalConfigDir(): string {
    return join(homeDir, ".config", "opencode");
  }

  /** Write a raw file into `dir` (created when missing). */
  function writeRaw(dir: string, name: string, content: string): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), content, "utf8");
  }

  /** Write the global `~/.config/opencode/opencode.jsonc` (plugin options) inside the fake home. */
  function writeGlobalConfig(options: string): void {
    writeRaw(globalConfigDir(), "opencode.jsonc", pluginConfig(options));
  }

  /** Fresh project dir, optionally with `.opencode/opencode.jsonc` (plugin options). */
  function makeProjectDir(options?: string): string {
    const dir = makeTempDir("session-manager-project-");
    if (options !== undefined) {
      writeProjectConfig(dir, options);
    }
    return dir;
  }

  function writeProjectConfig(directory: string, options: string): void {
    writeRaw(join(directory, ".opencode"), "opencode.jsonc", pluginConfig(options));
  }

  beforeEach(() => {
    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;

    // Point the global lookup at a disposable home so the real machine config
    // can never influence a test.
    homeDir = makeTempDir("session-manager-home-");
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;

    delete process.env.SESSION_MANAGER_LOG_LEVEL;
    resetLogger();
    resetSettingsCache();

    // Capture warnings through the logger's primary sink instead of stderr.
    warnings = [];
    const sink = vi.fn((entry: LogEntry) => {
      warnings.push(JSON.stringify(entry));
    }) as unknown as LogSink;
    configureLogger({ sink, level: "warn" });
  });

  afterEach(() => {
    process.env.HOME = originalHome;
    process.env.USERPROFILE = originalUserProfile;
    if (envLevelBackup === undefined) {
      delete process.env.SESSION_MANAGER_LOG_LEVEL;
    } else {
      process.env.SESSION_MANAGER_LOG_LEVEL = envLevelBackup;
    }

    resetSettingsCache();
    resetLogger();
    vi.restoreAllMocks();

    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("defaults", () => {
    it("returns the documented defaults when no config file exists anywhere", () => {
      const projectDir = makeProjectDir();

      expect(loadSettings(projectDir)).toEqual(DEFAULT_SETTINGS);
      expect(warnings).toHaveLength(0);
    });

    it("denies cross-project access by default for every tool", () => {
      const settings = loadSettings(makeProjectDir());

      expect(isCrossProjectAllowed("session_list", settings)).toBe(false);
      expect(isCrossProjectAllowed("session_notify", settings)).toBe(false);
      expect(isCrossProjectAllowed("session_rename", settings)).toBe(false);
    });

    it("ignores the retired session_list_projects / archive flags with a warning", () => {
      const projectDir = makeProjectDir(`{
        "crossProject": {
          "enabled": true,
          "tools": { "session_list_projects": true, "session_archive": true }
        }
      }`);

      const settings = loadSettings(projectDir);

      expect(settings.crossProject.tools).toEqual({ ...DEFAULT_SETTINGS.crossProject.tools });
      expect(isCrossProjectAllowed("session_list_projects", settings)).toBe(false);
      expect(warnings.some((entry) => entry.includes("session_list_projects"))).toBe(true);
    });
  });

  describe("global config", () => {
    it("applies the global file when no project file exists", () => {
      writeGlobalConfig(`{
        // global machine policy
        "crossProject": {
          "enabled": true,
          "tools": { "session_list": true }
        },
        "export": { "directory": "global-exports" }
      }`);

      const settings = loadSettings(makeProjectDir());

      expect(settings.crossProject.enabled).toBe(true);
      expect(settings.crossProject.tools.session_list).toBe(true);
      // Untouched tools keep their defaults.
      expect(settings.crossProject.tools.session_search).toBe(false);
      expect(settings.crossProject.tools.session_notify).toBe(false);
      expect(settings.export.directory).toBe("global-exports");
    });
  });

  describe("project config", () => {
    it("applies non-cross-project keys of the project file when no global file exists", () => {
      const projectDir = makeProjectDir(`{
        "export": { "directory": "project-exports" },
        "handoff": { "maxHops": 2 }
      }`);

      const settings = loadSettings(projectDir);

      expect(settings.export.directory).toBe("project-exports");
      expect(settings.handoff.maxHops).toBe(2);
      expect(warnings).toHaveLength(0);
    });

    it("cannot enable cross-project access: grants are ignored with a warning (ADR 0004 amendment)", () => {
      const projectDir = makeProjectDir(`{
        "crossProject": { "enabled": true, "tools": { "session_export": true, "session_list": true } },
        "export": { "directory": "project-exports" }
      }`);

      const settings = loadSettings(projectDir);

      expect(settings.crossProject).toEqual(DEFAULT_SETTINGS.crossProject);
      expect(isCrossProjectAllowed("session_export", settings)).toBe(false);
      expect(settings.export.directory).toBe("project-exports");
      const warning = warnings.find((entry) => entry.includes("only honored from the global file"));
      expect(warning).toBeDefined();
      expect(warning).toContain("crossProject.enabled");
      expect(warning).toContain("crossProject.tools.session_export");
      expect(warning).toContain("crossProject.tools.session_list");
    });

    it("cannot add a tool grant on top of a global enable", () => {
      writeGlobalConfig(`{ "crossProject": { "enabled": true, "tools": { "session_list": true } } }`);
      const projectDir = makeProjectDir(`{ "crossProject": { "tools": { "session_delete": true } } }`);

      const settings = loadSettings(projectDir);

      expect(isCrossProjectAllowed("session_list", settings)).toBe(true);
      expect(isCrossProjectAllowed("session_delete", settings)).toBe(false);
      expect(warnings.some((entry) => entry.includes("crossProject.tools.session_delete"))).toBe(true);
    });

    it("can narrow: disable a tool the global file granted", () => {
      writeGlobalConfig(`{
        "crossProject": { "enabled": true, "tools": { "session_list": true, "session_search": true } }
      }`);
      const projectDir = makeProjectDir(`{ "crossProject": { "tools": { "session_search": false } } }`);

      const settings = loadSettings(projectDir);

      expect(isCrossProjectAllowed("session_list", settings)).toBe(true);
      expect(isCrossProjectAllowed("session_search", settings)).toBe(false);
      expect(warnings).toHaveLength(0);
    });

    it("can narrow: switch cross-project access off entirely", () => {
      writeGlobalConfig(`{ "crossProject": { "enabled": true, "tools": { "session_list": true } } }`);
      const projectDir = makeProjectDir(`{ "crossProject": { "enabled": false } }`);

      const settings = loadSettings(projectDir);

      expect(settings.crossProject.enabled).toBe(false);
      expect(isCrossProjectAllowed("session_list", settings)).toBe(false);
    });
  });

  describe("merge (project wins per key)", () => {
    it("lets project scalars override global scalars", () => {
      writeGlobalConfig(`{
        "crossProject": { "enabled": true },
        "export": { "directory": "global-exports" }
      }`);
      const projectDir = makeProjectDir(`{
        "crossProject": { "enabled": false },
        "export": { "directory": "project-exports" }
      }`);

      const settings = loadSettings(projectDir);

      expect(settings.crossProject.enabled).toBe(false);
      expect(settings.export.directory).toBe("project-exports");
    });

    it("does NOT let a project enable what the global file disabled", () => {
      writeGlobalConfig(`{ "crossProject": { "enabled": false } }`);
      const projectDir = makeProjectDir(`{ "crossProject": { "enabled": true } }`);

      expect(loadSettings(projectDir).crossProject.enabled).toBe(false);
      expect(warnings.some((entry) => entry.includes("only honored from the global file"))).toBe(true);
    });

    it("keeps global values for keys the project file omits", () => {
      writeGlobalConfig(`{
        "crossProject": { "enabled": true },
        "export": { "directory": "global-exports" }
      }`);
      const projectDir = makeProjectDir(`{ "crossProject": { "tools": { "session_list": true } } }`);

      const settings = loadSettings(projectDir);

      expect(settings.crossProject.enabled).toBe(true);
      expect(settings.export.directory).toBe("global-exports");
    });

    it("merges crossProject.tools key-by-key instead of replacing the map", () => {
      writeGlobalConfig(`{
        "crossProject": {
          "enabled": true,
          "tools": { "session_list": true, "session_search": true, "session_analyze": true }
        }
      }`);
      const projectDir = makeProjectDir(`{
        "crossProject": { "tools": { "session_search": false, "session_export": true } }
      }`);

      const settings = loadSettings(projectDir);

      // Project `false` narrows its own key; a project `true` is ignored…
      expect(settings.crossProject.tools.session_search).toBe(false);
      expect(settings.crossProject.tools.session_export).toBe(false);
      // …and does not wipe the global entries for the other tools.
      expect(settings.crossProject.tools.session_list).toBe(true);
      expect(settings.crossProject.tools.session_analyze).toBe(true);
      // Anything neither file mentions stays at its default.
      expect(settings.crossProject.tools.session_delete).toBe(false);
      expect(settings.crossProject.tools.session_notify).toBe(false);
    });
  });

  describe("malformed and empty files", () => {
    it("falls back to defaults and warns on a malformed project file", () => {
      // jsonc-parser recovers from syntax errors, so this file would otherwise
      // yield `crossProject.enabled = true`. It must not.
      const projectDir = makeProjectDir(`{ "crossProject": { "enabled": true, ]]]`);

      const settings = loadSettings(projectDir);

      expect(settings).toEqual(DEFAULT_SETTINGS);
      expect(settings.crossProject.enabled).toBe(false);
      expect(warnings.some((entry) => entry.includes("Failed to parse project"))).toBe(true);
    });

    it("falls back to defaults and warns on a malformed global file", () => {
      writeGlobalConfig(`{ "crossProject": { "enabled": true, "tools": { session_list: yes } }`);

      const settings = loadSettings(makeProjectDir());

      expect(settings).toEqual(DEFAULT_SETTINGS);
      expect(warnings.some((entry) => entry.includes("Failed to parse global"))).toBe(true);
    });

    it("ignores a malformed project file without discarding the valid global file", () => {
      writeGlobalConfig(`{ "crossProject": { "enabled": true, "tools": { "session_list": true } } }`);
      const projectDir = makeProjectDir(`{ "crossProject": { "enabled": ,,, }`);

      const settings = loadSettings(projectDir);

      expect(settings.crossProject.enabled).toBe(true);
      expect(settings.crossProject.tools.session_list).toBe(true);
    });

    it("ignores a top-level value that is not an object", () => {
      const projectDir = makeProjectDir();
      writeRaw(join(projectDir, ".opencode"), "opencode.jsonc", `[1, 2, 3]`);

      expect(loadSettings(projectDir)).toEqual(DEFAULT_SETTINGS);
      expect(warnings.some((entry) => entry.includes("not a JSON object"))).toBe(true);
    });

    it("ignores plugin options that are not an object", () => {
      const projectDir = makeProjectDir(`[1, 2, 3]`);

      expect(loadSettings(projectDir)).toEqual(DEFAULT_SETTINGS);
      expect(warnings.some((entry) => entry.includes("plugin options: not a JSON object"))).toBe(true);
    });

    it("treats an empty file as no settings, without warning", () => {
      const projectDir = makeProjectDir();
      writeRaw(join(projectDir, ".opencode"), "opencode.jsonc", "");

      expect(loadSettings(projectDir)).toEqual(DEFAULT_SETTINGS);
      expect(warnings).toHaveLength(0);
    });

    it("treats a whitespace-only file as no settings, without warning", () => {
      const projectDir = makeProjectDir();
      writeRaw(join(projectDir, ".opencode"), "opencode.jsonc", "\n   \n\t\n");

      expect(loadSettings(projectDir)).toEqual(DEFAULT_SETTINGS);
      expect(warnings).toHaveLength(0);
    });
  });

  describe("unknown keys", () => {
    it("warns about an unknown top-level key and still applies the rest", () => {
      const projectDir = makeProjectDir(`{
        "nonsense": 42,
        "export": { "directory": "out" }
      }`);

      const settings = loadSettings(projectDir);

      expect(settings.export.directory).toBe("out");
      const warning = warnings.find((entry) =>
        entry.includes("Ignoring unknown session-manager config keys")
      );
      expect(warning).toBeDefined();
      expect(warning).toContain("nonsense");
    });

    it("warns about an unknown tool name and still applies the known ones", () => {
      writeGlobalConfig(`{
        "crossProject": {
          "enabled": true,
          "tools": { "session_list": true, "session_nope": true }
        }
      }`);

      const settings = loadSettings(makeProjectDir());

      expect(settings.crossProject.tools.session_list).toBe(true);
      expect(settings.crossProject.tools).not.toHaveProperty("session_nope");
      const warning = warnings.find((entry) =>
        entry.includes("Ignoring unknown crossProject.tools config keys")
      );
      expect(warning).toBeDefined();
      expect(warning).toContain("session_nope");
    });

    it("warns about unknown keys inside crossProject and export", () => {
      const projectDir = makeProjectDir(`{
        "crossProject": { "enabled": true, "bogus": 1 },
        "export": { "directory": "out", "alsoBogus": true }
      }`);

      loadSettings(projectDir);

      expect(
        warnings.some((entry) => entry.includes("Ignoring unknown crossProject config keys"))
      ).toBe(true);
      expect(warnings.some((entry) => entry.includes("Ignoring unknown export config keys"))).toBe(
        true
      );
    });

    it("accepts $schema and the logger keys without warning", () => {
      // logLevel/logFile live in the same file and are consumed by logger.ts.
      const projectDir = makeProjectDir(`{
        "$schema": "./session-manager.schema.json",
        "logLevel": "debug",
        "logFile": true,
        "crossProject": { "enabled": false }
      }`);

      const settings = loadSettings(projectDir);

      expect(settings.crossProject.enabled).toBe(false);
      expect(warnings).toHaveLength(0);
    });
  });

  /**
   * Phase 11a — `handoff.maxHops`, the cap on `session_handoff` chain depth.
   *
   * The security-relevant direction is one-way: a bad or broken config must
   * never produce a LARGER cap than the default, and must never produce "no
   * cap". `0` is the only value that means "disabled" and it is a legitimate
   * setting, not a degradation.
   */
  describe("handoff.maxHops", () => {
    it("defaults to 3 when no config file exists anywhere", () => {
      const settings = loadSettings(makeProjectDir());

      expect(settings.handoff).toEqual(DEFAULT_SETTINGS.handoff);
      expect(warnings).toHaveLength(0);
    });

    it("takes the global value when no project file exists", () => {
      writeGlobalConfig(`{ "handoff": { "maxHops": 5 } }`);

      expect(loadSettings(makeProjectDir()).handoff.maxHops).toBe(5);
    });

    it("takes a lower project value when no global file exists", () => {
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": 2 } }`);

      expect(loadSettings(projectDir).handoff.maxHops).toBe(2);
      expect(warnings).toHaveLength(0);
    });

    it("ignores a project value above the default cap, with a warning", () => {
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": 7 } }`);

      expect(loadSettings(projectDir).handoff.maxHops).toBe(3);
      expect(warnings.some((entry) => entry.includes("may only lower the hop cap"))).toBe(true);
    });

    it("ignores a project value above the global cap, with a warning", () => {
      writeGlobalConfig(`{ "handoff": { "maxHops": 5 } }`);
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": 50 } }`);

      expect(loadSettings(projectDir).handoff.maxHops).toBe(5);
      expect(warnings.some((entry) => entry.includes("may only lower the hop cap"))).toBe(true);
    });

    it("accepts a project value equal to the global cap", () => {
      writeGlobalConfig(`{ "handoff": { "maxHops": 5 } }`);
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": 5 } }`);

      expect(loadSettings(projectDir).handoff.maxHops).toBe(5);
      expect(warnings).toHaveLength(0);
    });

    it("lets the global file raise the cap above the default", () => {
      writeGlobalConfig(`{ "handoff": { "maxHops": 10 } }`);
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": 8 } }`);

      expect(loadSettings(projectDir).handoff.maxHops).toBe(8);
    });

    it("keeps a direct-file lowering when .opencode/opencode.jsonc tries to raise it back", () => {
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": 2 } }`);
      writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "handoff": { "maxHops": 1 } }`));

      expect(loadSettings(projectDir).handoff.maxHops).toBe(1);
      expect(warnings.some((entry) => entry.includes("may only lower the hop cap"))).toBe(true);
    });

    it("lets the project file override the global one", () => {
      writeGlobalConfig(`{ "handoff": { "maxHops": 5 } }`);
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": 1 } }`);

      expect(loadSettings(projectDir).handoff.maxHops).toBe(1);
    });

    it("keeps the global value when the project file omits handoff entirely", () => {
      writeGlobalConfig(`{ "handoff": { "maxHops": 6 } }`);
      const projectDir = makeProjectDir(`{ "export": { "directory": "out" } }`);

      const settings = loadSettings(projectDir);

      expect(settings.handoff.maxHops).toBe(6);
      expect(settings.export.directory).toBe("out");
    });

    it("accepts 0 — the documented way to disable handoff", () => {
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": 0 } }`);

      expect(loadSettings(projectDir).handoff.maxHops).toBe(0);
      expect(warnings).toHaveLength(0);
    });

    it("falls back to 3 on a malformed project file, NOT to no cap", () => {
      // jsonc-parser recovers from syntax errors, so this file would otherwise
      // yield `maxHops: 99`.
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": 99, ]]]`);

      const settings = loadSettings(projectDir);

      expect(settings.handoff.maxHops).toBe(3);
      expect(settings).toEqual(DEFAULT_SETTINGS);
      expect(warnings.some((entry) => entry.includes("Failed to parse project"))).toBe(true);
    });

    it("falls back to 3 on a malformed global file", () => {
      writeGlobalConfig(`{ "handoff": { "maxHops": 99 `);

      const settings = loadSettings(makeProjectDir());

      expect(settings.handoff.maxHops).toBe(3);
      expect(warnings.some((entry) => entry.includes("Failed to parse global"))).toBe(true);
    });

    it.each([
      ["a negative number", "-1"],
      ["a fractional number", "2.5"],
      ["a huge fractional number", "99.5"],
      ["an out-of-range exponent (Infinity)", "1e400"],
    ])("ignores %s with a warning and keeps the default 3", (_label, value) => {
      // QA security re-check Major 1: an invalid value is dropped at the
      // merge, per key, and never reaches zod (a schema failure would reset
      // the whole object, which can RAISE a tighter global cap).
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": ${value} } }`);

      const settings = loadSettings(projectDir);

      expect(settings.handoff.maxHops).toBe(3);
      expect(
        warnings.some((entry) => entry.includes("Ignoring handoff.maxHops in a project opencode config: not a non-negative integer"))
      ).toBe(true);
      expect(
        warnings.some((entry) => entry.includes("Invalid session-manager settings after merge"))
      ).toBe(false);
    });

    it.each([
      ["a numeric string", `"5"`],
      ["null", "null"],
      ["a boolean", "true"],
      ["an array", "[5]"],
      ["an object", `{ "value": 5 }`],
    ])("drops %s at the merge and falls back to 3", (_label, value) => {
      // The merge only forwards `typeof === "number"`, so a non-number never
      // reaches zod at all: `handoff` arrives as `{}` and the default applies.
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": ${value} } }`);

      expect(loadSettings(projectDir).handoff.maxHops).toBe(3);
    });

    it("keeps the global cap when the project maxHops is invalid", () => {
      writeGlobalConfig(`{ "handoff": { "maxHops": 9 } }`);
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": -4 } }`);

      // The invalid project value is ignored (warning); the trusted global
      // cap stays in force, nothing is reset.
      expect(loadSettings(projectDir).handoff.maxHops).toBe(9);
      expect(warnings.some((entry) => entry.includes("not a non-negative integer"))).toBe(true);
    });

    // QA security re-check Major 1: with a TIGHT global cap (0 = handoff
    // disabled, or 1), a hostile project file must not be able to raise it
    // to the looser default 3 by tripping the schema with an invalid value.
    describe("a tight global cap survives an invalid project maxHops", () => {
      const invalidValues: Array<[string, string]> = [
        ["a negative number", "-1"],
        ["a fractional number", "0.5"],
        ["an out-of-range exponent (Infinity)", "1e400"],
        ["a string", `"x"`],
        ["null", "null"],
        ["a boolean", "true"],
        ["an array", "[5]"],
        ["an object", `{ "value": 5 }`],
      ];

      for (const globalCap of [0, 1]) {
        it.each(invalidValues)(`global ${globalCap}, project %s (.opencode file) -> cap stays ${globalCap}`, (_label, value) => {
          writeGlobalConfig(`{ "handoff": { "maxHops": ${globalCap} } }`);
          const projectDir = makeProjectDir(`{ "handoff": { "maxHops": ${value} } }`);

          const settings = loadSettings(projectDir);

          expect(settings.handoff.maxHops).toBe(globalCap);
          expect(settings.handoff.maxHops).toBeLessThanOrEqual(globalCap);
          expect(warnings.some((entry) => entry.includes("Invalid session-manager settings after merge"))).toBe(false);
        });

        it.each(invalidValues)(`global ${globalCap}, project %s (direct file) -> cap stays ${globalCap}`, (_label, value) => {
          writeGlobalConfig(`{ "handoff": { "maxHops": ${globalCap} } }`);
          const projectDir = makeProjectDir();
          writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "handoff": { "maxHops": ${value} } }`));

          expect(loadSettings(projectDir).handoff.maxHops).toBe(globalCap);
        });
      }

      it("global 0, both project files invalid -> cap stays 0", () => {
        writeGlobalConfig(`{ "handoff": { "maxHops": 0 } }`);
        const projectDir = makeProjectDir(`{ "handoff": { "maxHops": -1 } }`);
        writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "handoff": { "maxHops": 0.5 } }`));

        expect(loadSettings(projectDir).handoff.maxHops).toBe(0);
      });

      it("global 1, invalid in the direct file and a valid lower 0 in .opencode -> 0", () => {
        writeGlobalConfig(`{ "handoff": { "maxHops": 1 } }`);
        const projectDir = makeProjectDir(`{ "handoff": { "maxHops": 0 } }`);
        writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "handoff": { "maxHops": -1 } }`));

        expect(loadSettings(projectDir).handoff.maxHops).toBe(0);
      });
    });

    it("ignores an invalid GLOBAL maxHops with a warning and keeps the default", () => {
      writeGlobalConfig(`{ "handoff": { "maxHops": -1 } }`);

      expect(loadSettings(makeProjectDir()).handoff.maxHops).toBe(3);
      expect(
        warnings.some((entry) => entry.includes("Ignoring handoff.maxHops in a global opencode config: not a non-negative integer"))
      ).toBe(true);
    });

    it("an invalid maxHops never resets other keys: global grants stay, project grants stay ignored", () => {
      writeGlobalConfig(`{
        "crossProject": { "enabled": true, "tools": { "session_handoff": true } },
        "handoff": { "maxHops": 0 }
      }`);
      const projectDir = makeProjectDir(`{
        "crossProject": { "enabled": true, "tools": { "session_export": true } },
        "handoff": { "maxHops": -1 }
      }`);

      const settings = loadSettings(projectDir);

      expect(settings.handoff.maxHops).toBe(0);
      expect(settings.crossProject.enabled).toBe(true);
      expect(isCrossProjectAllowed("session_handoff", settings)).toBe(true);
      expect(isCrossProjectAllowed("session_export", settings)).toBe(false);
      expect(warnings.some((entry) => entry.includes("Invalid session-manager settings after merge"))).toBe(false);
    });

    it("an invalid project maxHops in a project-only setup still leaves crossProject disabled", () => {
      // The former whole-object reset also disabled crossProject; the
      // per-key drop keeps that outcome (a project file can never grant).
      const projectDir = makeProjectDir(`{
        "crossProject": { "enabled": true, "tools": { "session_handoff": true } },
        "handoff": { "maxHops": -1 }
      }`);

      const settings = loadSettings(projectDir);

      expect(settings.handoff.maxHops).toBe(3);
      expect(settings.crossProject.enabled).toBe(false);
      expect(isCrossProjectAllowed("session_handoff", settings)).toBe(false);
    });

    it("warns about an unknown key inside handoff and ignores it", () => {
      const projectDir = makeProjectDir(`{
        "handoff": { "maxHops": 2, "maxDepth": 99, "enabled": false }
      }`);

      const settings = loadSettings(projectDir);

      // 2: a project file may only lower the default cap of 3.
      expect(settings.handoff.maxHops).toBe(2);
      expect(settings.handoff).not.toHaveProperty("maxDepth");
      expect(settings.handoff).not.toHaveProperty("enabled");
      const warning = warnings.find((entry) =>
        entry.includes("Ignoring unknown handoff config keys")
      );
      expect(warning).toBeDefined();
      expect(warning).toContain("maxDepth");
      expect(warning).toContain("enabled");
    });

    it("warns about unknown keys in a GLOBAL handoff block too", () => {
      writeGlobalConfig(`{ "handoff": { "maxHops": 2, "nonsense": 1 } }`);

      const settings = loadSettings(makeProjectDir());

      expect(settings.handoff.maxHops).toBe(2);
      expect(
        warnings.some((entry) => entry.includes("Ignoring unknown handoff config keys"))
      ).toBe(true);
    });

    it("does not warn about `handoff` as a top-level key", () => {
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": 2 } }`);

      loadSettings(projectDir);

      expect(
        warnings.some((entry) => entry.includes("Ignoring unknown session-manager config keys"))
      ).toBe(false);
    });

    it("ignores a handoff value that is not an object", () => {
      const projectDir = makeProjectDir(`{ "handoff": 5 }`);

      expect(loadSettings(projectDir).handoff.maxHops).toBe(3);
    });
  });

  describe("config file sources (ADR 0010)", () => {
    const GRANT = `{ "crossProject": { "enabled": true, "tools": { "session_list": true } } }`;

    it("never reads the legacy session-manager.jsonc files", () => {
      writeRaw(globalConfigDir(), "session-manager.jsonc", GRANT);
      const projectDir = makeProjectDir();
      writeRaw(
        join(projectDir, ".opencode"),
        "session-manager.jsonc",
        `{ "export": { "directory": "legacy" }, "handoff": { "maxHops": 9 } }`
      );

      expect(loadSettings(projectDir)).toEqual(DEFAULT_SETTINGS);
      expect(warnings).toHaveLength(0);
    });

    it("reads the project's direct <dir>/opencode.jsonc", () => {
      const projectDir = makeProjectDir();
      writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "export": { "directory": "direct" } }`));

      expect(loadSettings(projectDir).export.directory).toBe("direct");
    });

    it("lets .opencode/opencode.jsonc override the direct project file", () => {
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": 1 } }`);
      writeRaw(
        projectDir,
        "opencode.jsonc",
        pluginConfig(`{ "handoff": { "maxHops": 2 }, "export": { "directory": "direct" } }`)
      );

      const settings = loadSettings(projectDir);

      expect(settings.handoff.maxHops).toBe(1);
      expect(settings.export.directory).toBe("direct");
    });

    it("does not let the direct project file grant cross-project access either", () => {
      const projectDir = makeProjectDir();
      writeRaw(projectDir, "opencode.jsonc", pluginConfig(GRANT));

      const settings = loadSettings(projectDir);

      expect(settings.crossProject).toEqual(DEFAULT_SETTINGS.crossProject);
      const warning = warnings.find((entry) => entry.includes("only honored from the global file"));
      expect(warning).toBeDefined();
      expect(warning).toContain("crossProject.enabled");
      expect(warning).toContain("crossProject.tools.session_list");
    });

    it("keeps a direct-file narrowing even when .opencode/opencode.jsonc says true", () => {
      writeGlobalConfig(GRANT);
      const projectDir = makeProjectDir(`{ "crossProject": { "tools": { "session_list": true } } }`);
      writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "crossProject": { "tools": { "session_list": false } } }`));

      const settings = loadSettings(projectDir);

      expect(settings.crossProject.tools.session_list).toBe(false);
      expect(isCrossProjectAllowed("session_list", settings)).toBe(false);
      expect(warnings.some((entry) => entry.includes("crossProject.tools.session_list"))).toBe(true);
    });

    it("does not grant anything from a __proto__ payload in a project file", () => {
      const projectDir = makeProjectDir(
        `{ "crossProject": { "__proto__": { "enabled": true }, "tools": { "__proto__": { "session_list": true } } } }`
      );

      const settings = loadSettings(projectDir);

      expect(settings.crossProject).toEqual(DEFAULT_SETTINGS.crossProject);
      expect(isCrossProjectAllowed("session_list", settings)).toBe(false);
      expect(({} as Record<string, unknown>).enabled).toBeUndefined();
    });

    it("lets the direct project file narrow a global grant", () => {
      writeGlobalConfig(GRANT);
      const projectDir = makeProjectDir();
      writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "crossProject": { "tools": { "session_list": false } } }`));

      expect(isCrossProjectAllowed("session_list", loadSettings(projectDir))).toBe(false);
    });

    it("falls back to the global opencode.json when opencode.jsonc is absent", () => {
      writeRaw(globalConfigDir(), "opencode.json", pluginConfig(GRANT));

      expect(isCrossProjectAllowed("session_list", loadSettings(makeProjectDir()))).toBe(true);
    });

    it("prefers the global opencode.jsonc over opencode.json", () => {
      writeRaw(globalConfigDir(), "opencode.json", pluginConfig(GRANT));
      writeGlobalConfig(`{ "crossProject": { "enabled": false } }`);

      expect(isCrossProjectAllowed("session_list", loadSettings(makeProjectDir()))).toBe(false);
    });

    it("matches a versioned package name", () => {
      writeRaw(globalConfigDir(), "opencode.jsonc", pluginConfig(GRANT, "opencode-session-manager@1.2.3"));

      expect(isCrossProjectAllowed("session_list", loadSettings(makeProjectDir()))).toBe(true);
    });

    it("ignores another package's options and a look-alike package name", () => {
      // pluginConfig always adds a `some-other-plugin` entry that enables crossProject.
      writeRaw(globalConfigDir(), "opencode.jsonc", pluginConfig(GRANT, "opencode-session-manager-fork"));

      expect(loadSettings(makeProjectDir())).toEqual(DEFAULT_SETTINGS);
    });

    it("yields defaults for a config file without a plugins array or entry options", () => {
      writeRaw(globalConfigDir(), "opencode.jsonc", `{ "model": "x", "plugins": ["opencode-session-manager"] }`);
      const projectDir = makeProjectDir();
      writeRaw(projectDir, "opencode.jsonc", `{ "plugins": [{ "package": "opencode-session-manager" }] }`);

      expect(loadSettings(projectDir)).toEqual(DEFAULT_SETTINGS);
      expect(warnings).toHaveLength(0);
    });

    it("does not warn about the host config's own top-level keys", () => {
      writeGlobalConfig(`{ "export": { "directory": "g" } }`);

      loadSettings(makeProjectDir());

      expect(warnings).toHaveLength(0);
    });

    it("discards the WHOLE file when any part of it is malformed", () => {
      writeRaw(
        globalConfigDir(),
        "opencode.jsonc",
        `{ "plugins": [{ "package": "opencode-session-manager", "options": ${GRANT} }], "model": ]]] }`
      );

      expect(loadSettings(makeProjectDir())).toEqual(DEFAULT_SETTINGS);
      expect(warnings.some((entry) => entry.includes("Failed to parse global"))).toBe(true);
    });
  });

  /**
   * Epic K / K5 — the handoff/notify permission ladder: global grants,
   * project tightens only, pins, fail-closed global typos, askTimeoutMs.
   */
  describe("handoff permission ladder (Epic K)", () => {
    const globalFile = () => join(globalConfigDir(), "opencode.jsonc");
    const directFile = (dir: string) => join(dir, "opencode.jsonc");
    const dotOpencodeFile = (dir: string) => join(dir, ".opencode", "opencode.jsonc");

    const warned = (needle: string) => warnings.some((entry) => entry.includes(needle));
    const warningEntry = (needle: string): LogEntry => {
      const found = warnings.find((entry) => entry.includes(needle));
      expect(found, `warning containing "${needle}"`).toBeDefined();
      return JSON.parse(found as string) as LogEntry;
    };

    it("has the documented defaults and an empty provenance", () => {
      const settings = loadSettings(makeProjectDir());

      expect(settings.handoff).toEqual({
        maxHops: 3,
        send: { sameProject: "allow", otherProjects: "ask" },
        receive: { sameProject: "allow", otherProjects: "deny", allowList: [] },
        askTimeoutMs: 300000,
      });
      expect(getHandoffProvenance(settings)).toEqual({
        receivePinned: { sameProject: null, otherProjects: null },
        ignoredGrants: [],
      });
      expect(warnings).toHaveLength(0);
    });

    it("reports an empty provenance for settings not produced by loadSettings", () => {
      expect(getHandoffProvenance({ ...DEFAULT_SETTINGS })).toEqual({
        receivePinned: { sameProject: null, otherProjects: null },
        ignoredGrants: [],
      });
    });

    describe("global grants", () => {
      it("applies every global cell, the allowList (deduplicated) and the timeout", () => {
        writeGlobalConfig(`{
          "handoff": {
            "send": { "sameProject": "ask", "otherProjects": "allow" },
            "receive": { "sameProject": "ask", "otherProjects": "ask", "allowList": ["prj_a", "prj_b", "prj_a"] },
            "askTimeoutMs": 900000
          }
        }`);

        expect(loadSettings(makeProjectDir()).handoff).toEqual({
          maxHops: 3,
          send: { sameProject: "ask", otherProjects: "allow" },
          receive: { sameProject: "ask", otherProjects: "ask", allowList: ["prj_a", "prj_b"] },
          askTimeoutMs: 900000,
        });
        expect(warnings).toHaveLength(0);
      });

      it("ignores an invalid global allowList with a warning (default empty list stays)", () => {
        writeGlobalConfig(`{ "handoff": { "receive": { "allowList": ["ok", 5] } } }`);

        expect(loadSettings(makeProjectDir()).handoff.receive.allowList).toEqual([]);
        expect(warned("Ignoring handoff.receive.allowList in a global opencode config")).toBe(true);
      });

      it("uses the camelCase allowList key only (snake_case is an unknown key)", () => {
        writeGlobalConfig(`{ "handoff": { "receive": { "allow_list": ["prj_a"] } } }`);

        const settings = loadSettings(makeProjectDir());

        expect(settings.handoff.receive.allowList).toEqual([]);
        expect(warningEntry("Ignoring unknown handoff.receive config keys").extra).toMatchObject({ keys: "allow_list" });
      });
    });

    describe("project tier may only tighten", () => {
      it("ignores a looser project 'allow' (default ask), records and warns", () => {
        const projectDir = makeProjectDir(`{ "handoff": { "send": { "otherProjects": "allow" } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.send.otherProjects).toBe("ask");
        expect(getHandoffProvenance(settings).ignoredGrants).toEqual([
          {
            key: "handoff.send.otherProjects",
            path: dotOpencodeFile(projectDir),
            value: "allow",
            effective: "ask",
            effectiveFrom: "default",
          },
        ]);
        const extra = warningEntry("Ignoring handoff.send.otherProjects in a project opencode config").extra ?? {};
        expect(extra).toMatchObject({
          key: "handoff.send.otherProjects",
          path: dotOpencodeFile(projectDir),
          value: "allow",
          effective: "ask",
          effectiveFrom: "default",
        });
      });

      it("names both the project file and the global file in the warning", () => {
        writeGlobalConfig(`{ "handoff": { "send": { "otherProjects": "deny" } } }`);
        const projectDir = makeProjectDir(`{ "handoff": { "send": { "otherProjects": "allow" } } }`);

        loadSettings(projectDir);

        expect(warningEntry("Ignoring handoff.send.otherProjects").extra).toMatchObject({
          path: dotOpencodeFile(projectDir),
          global: globalFile(),
          effectiveFrom: globalFile(),
        });
      });

      it.each([
        ["send.sameProject", (s: SessionManagerSettings) => s.handoff.send.sameProject],
        ["send.otherProjects", (s: SessionManagerSettings) => s.handoff.send.otherProjects],
        ["receive.sameProject", (s: SessionManagerSettings) => s.handoff.receive.sameProject],
        ["receive.otherProjects", (s: SessionManagerSettings) => s.handoff.receive.otherProjects],
      ])("a project 'allow' on %s never loosens a global deny", (cell, read) => {
        writeGlobalConfig(`{ "handoff": {
          "send": { "sameProject": "deny", "otherProjects": "deny" },
          "receive": { "sameProject": "deny", "otherProjects": "deny" }
        } }`);
        const [section, name] = cell.split(".");
        const projectDir = makeProjectDir(`{ "handoff": { "${section}": { "${name}": "allow" } } }`);

        const settings = loadSettings(projectDir);

        expect(read(settings)).toBe("deny");
        expect(getHandoffProvenance(settings).ignoredGrants.map((grant) => grant.key)).toEqual([`handoff.${cell}`]);
      });

      it("applies a project value that is as strict or stricter", () => {
        const projectDir = makeProjectDir(`{ "handoff": {
          "send": { "sameProject": "ask", "otherProjects": "deny" },
          "receive": { "sameProject": "deny" }
        } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.send).toEqual({ sameProject: "ask", otherProjects: "deny" });
        expect(settings.handoff.receive.sameProject).toBe("deny");
        expect(getHandoffProvenance(settings).ignoredGrants).toEqual([]);
        expect(warnings).toHaveLength(0);
      });

      it("tightens a global grant (global allow, project ask)", () => {
        writeGlobalConfig(`{ "handoff": { "send": { "otherProjects": "allow" } } }`);
        const projectDir = makeProjectDir(`{ "handoff": { "send": { "otherProjects": "ask" } } }`);

        expect(loadSettings(projectDir).handoff.send.otherProjects).toBe("ask");
        expect(warnings).toHaveLength(0);
      });

      it("ignores a project allowList and warns (a project can never add trusted senders)", () => {
        writeGlobalConfig(`{ "handoff": { "receive": { "allowList": ["prj_trusted"] } } }`);
        const projectDir = makeProjectDir(`{ "handoff": { "receive": { "allowList": ["prj_evil"] } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.receive.allowList).toEqual(["prj_trusted"]);
        expect(getHandoffProvenance(settings).ignoredGrants).toMatchObject([
          { key: "handoff.receive.allowList", path: dotOpencodeFile(projectDir), value: '["prj_evil"]' },
        ]);
        expect(warned("Ignoring handoff.receive.allowList in a project opencode config")).toBe(true);
      });

      it("ignores a project allowList when the global file has none", () => {
        const projectDir = makeProjectDir(`{ "handoff": { "receive": { "allowList": ["prj_evil"] } } }`);

        expect(loadSettings(projectDir).handoff.receive.allowList).toEqual([]);
      });

      it("ignores an invalid project cell with a warning, leaving the cell untouched", () => {
        const projectDir = makeProjectDir(`{ "handoff": { "send": { "otherProjects": "maybe", "sameProject": 5 } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.send).toEqual({ sameProject: "allow", otherProjects: "ask" });
        expect(getHandoffProvenance(settings).ignoredGrants).toEqual([]);
        expect(warned("Ignoring handoff.send.otherProjects in a project opencode config: not one of allow, ask, deny")).toBe(true);
        expect(warned("Ignoring handoff.send.sameProject in a project opencode config: not one of allow, ask, deny")).toBe(true);
      });

      it("ignores a non-object project handoff.send / handoff.receive", () => {
        const projectDir = makeProjectDir(`{ "handoff": { "send": "deny", "receive": [] } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.send).toEqual({ sameProject: "allow", otherProjects: "ask" });
        expect(settings.handoff.receive).toEqual({ sameProject: "allow", otherProjects: "deny", allowList: [] });
        expect(warned("Invalid handoff.send in a project opencode config: not a JSON object; ignoring it")).toBe(true);
      });
    });

    describe("handoff.askTimeoutMs", () => {
      it("defaults to 300000", () => {
        expect(loadSettings(makeProjectDir()).handoff.askTimeoutMs).toBe(300000);
      });

      it("ignores a project raise (recorded, warned) and applies a project lowering", () => {
        const raised = makeProjectDir(`{ "handoff": { "askTimeoutMs": 600000 } }`);
        const raisedSettings = loadSettings(raised);
        expect(raisedSettings.handoff.askTimeoutMs).toBe(300000);
        expect(getHandoffProvenance(raisedSettings).ignoredGrants).toEqual([
          {
            key: "handoff.askTimeoutMs",
            path: dotOpencodeFile(raised),
            value: "600000",
            effective: "300000",
            effectiveFrom: "default",
          },
        ]);
        expect(warned("a project file may only lower the ask timeout")).toBe(true);

        const lowered = makeProjectDir(`{ "handoff": { "askTimeoutMs": 1000 } }`);
        expect(loadSettings(lowered).handoff.askTimeoutMs).toBe(1000);
      });

      it("lets the global file raise it, and a project only lower it from there", () => {
        writeGlobalConfig(`{ "handoff": { "askTimeoutMs": 900000 } }`);

        expect(loadSettings(makeProjectDir()).handoff.askTimeoutMs).toBe(900000);
        expect(loadSettings(makeProjectDir(`{ "handoff": { "askTimeoutMs": 950000 } }`)).handoff.askTimeoutMs).toBe(900000);
        expect(loadSettings(makeProjectDir(`{ "handoff": { "askTimeoutMs": 5000 } }`)).handoff.askTimeoutMs).toBe(5000);
      });

      it("never lets a later project file raise a lowered value back", () => {
        const projectDir = makeProjectDir(`{ "handoff": { "askTimeoutMs": 200000 } }`);
        writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "handoff": { "askTimeoutMs": 100000 } }`));

        // The direct file lowers to 100000, then .opencode/ (200000) is a raise relative to it.
        expect(loadSettings(projectDir).handoff.askTimeoutMs).toBe(100000);
        expect(warned("a project file may only lower the ask timeout")).toBe(true);
      });

      it.each([
        ["zero", "0"],
        ["negative", "-5"],
        ["fractional", "1.5"],
        ["a string", `"soon"`],
      ])("ignores %s with a warning and keeps the previous value", (_label, value) => {
        writeGlobalConfig(`{ "handoff": { "askTimeoutMs": 60000 } }`);
        const projectDir = makeProjectDir(`{ "handoff": { "askTimeoutMs": ${value} } }`);

        expect(loadSettings(projectDir).handoff.askTimeoutMs).toBe(60000);
        expect(warned("not a positive integer")).toBe(true);
      });
    });

    describe("invalid and malformed GLOBAL cells fail closed", () => {
      it.each([
        ["send.sameProject", "send", "sameProject"],
        ["send.otherProjects", "send", "otherProjects"],
        ["receive.sameProject", "receive", "sameProject"],
        ["receive.otherProjects", "receive", "otherProjects"],
      ])("an invalid global %s becomes deny with a 'failing closed' warning", (cell, section, name) => {
        writeGlobalConfig(`{ "handoff": { "${section}": { "${name}": "alow" } } }`);

        const settings = loadSettings(makeProjectDir());
        const handoff = settings.handoff as unknown as Record<string, Record<string, string>>;

        expect(handoff[section][name]).toBe("deny");
        expect(warningEntry(`Invalid handoff.${cell} in the global opencode config`).message).toContain("failing closed to deny");
      });

      it("a typo in one global cell leaves the other cells at their defaults", () => {
        writeGlobalConfig(`{ "handoff": { "send": { "otherProjects": "permit" } } }`);

        const settings = loadSettings(makeProjectDir());

        expect(settings.handoff.send).toEqual({ sameProject: "allow", otherProjects: "deny" });
        expect(settings.handoff.receive).toEqual({ sameProject: "allow", otherProjects: "deny", allowList: [] });
      });

      it("a project cannot loosen a failed-closed global cell", () => {
        writeGlobalConfig(`{ "handoff": { "send": { "otherProjects": "alow" } } }`);
        const projectDir = makeProjectDir(`{ "handoff": { "send": { "otherProjects": "allow" } } }`);

        expect(loadSettings(projectDir).handoff.send.otherProjects).toBe("deny");
      });

      it("a non-object global handoff denies every send/receive cell", () => {
        writeGlobalConfig(`{ "handoff": 5 }`);

        const settings = loadSettings(makeProjectDir());

        expect(settings.handoff.send).toEqual({ sameProject: "deny", otherProjects: "deny" });
        expect(settings.handoff.receive).toEqual({ sameProject: "deny", otherProjects: "deny", allowList: [] });
        expect(settings.handoff.maxHops).toBe(3);
        expect(warned("Invalid handoff in the global opencode config: not a JSON object; failing closed to deny")).toBe(true);
      });

      it.each([
        ["a string", `"nope"`],
        ["null", "null"],
        ["an array", "[]"],
      ])("a global handoff.send that is %s denies the send cells only", (_label, value) => {
        writeGlobalConfig(`{ "handoff": { "send": ${value} } }`);

        const settings = loadSettings(makeProjectDir());

        expect(settings.handoff.send).toEqual({ sameProject: "deny", otherProjects: "deny" });
        expect(settings.handoff.receive).toEqual({ sameProject: "allow", otherProjects: "deny", allowList: [] });
        expect(warned("Invalid handoff.send in a global opencode config: not a JSON object; failing closed to deny")).toBe(true);
      });

      it("a global handoff.receive that is not an object denies the receive cells only", () => {
        writeGlobalConfig(`{ "handoff": { "receive": "allow" } }`);

        const settings = loadSettings(makeProjectDir());

        expect(settings.handoff.receive).toEqual({ sameProject: "deny", otherProjects: "deny", allowList: [] });
        expect(settings.handoff.send).toEqual({ sameProject: "allow", otherProjects: "ask" });
      });

      it("a project cannot loosen a failed-closed global handoff block", () => {
        writeGlobalConfig(`{ "handoff": 5 }`);
        const projectDir = makeProjectDir(`{ "handoff": { "send": { "sameProject": "allow" }, "receive": { "sameProject": "allow" } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.send.sameProject).toBe("deny");
        expect(settings.handoff.receive.sameProject).toBe("deny");
      });
    });

    describe("project pins (receive cells)", () => {
      it("records a project 'ask' as a pin even under an effective default deny (cell stays deny, no ignored grant)", () => {
        const projectDir = makeProjectDir(`{ "handoff": { "receive": { "otherProjects": "ask" } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.receive.otherProjects).toBe("deny");
        expect(getHandoffProvenance(settings).receivePinned).toEqual({ sameProject: null, otherProjects: "ask" });
        expect(getHandoffProvenance(settings).ignoredGrants).toEqual([]);
        expect(warnings).toHaveLength(0);
      });

      it("records a project 'deny' pin under a global allow", () => {
        writeGlobalConfig(`{ "handoff": { "receive": { "otherProjects": "allow", "allowList": ["prj_x"] } } }`);
        const projectDir = makeProjectDir(`{ "handoff": { "receive": { "otherProjects": "deny" } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.receive.otherProjects).toBe("deny");
        expect(getHandoffProvenance(settings).receivePinned.otherProjects).toBe("deny");
      });

      it("records a pin on the sameProject cell too", () => {
        writeGlobalConfig(`{ "handoff": { "receive": { "sameProject": "allow" } } }`);
        const projectDir = makeProjectDir(`{ "handoff": { "receive": { "sameProject": "ask" } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.receive.sameProject).toBe("ask");
        expect(getHandoffProvenance(settings).receivePinned).toEqual({ sameProject: "ask", otherProjects: null });
      });

      it("a project 'allow' is never a pin: it is an ignored grant", () => {
        const projectDir = makeProjectDir(`{ "handoff": { "receive": { "otherProjects": "allow" } } }`);

        const settings = loadSettings(projectDir);

        expect(getHandoffProvenance(settings).receivePinned.otherProjects).toBeNull();
        expect(getHandoffProvenance(settings).ignoredGrants.map((grant) => grant.key)).toEqual([
          "handoff.receive.otherProjects",
        ]);
      });

      it("a global value never creates a pin", () => {
        writeGlobalConfig(`{ "handoff": { "receive": { "otherProjects": "deny", "sameProject": "ask" } } }`);

        expect(getHandoffProvenance(loadSettings(makeProjectDir())).receivePinned).toEqual({
          sameProject: null,
          otherProjects: null,
        });
      });

      it("keeps the strictest pin across both project files (ask then deny, and deny then ask)", () => {
        const askThenDeny = makeProjectDir(`{ "handoff": { "receive": { "otherProjects": "deny" } } }`);
        writeRaw(askThenDeny, "opencode.jsonc", pluginConfig(`{ "handoff": { "receive": { "otherProjects": "ask" } } }`));
        const askThenDenySettings = loadSettings(askThenDeny);
        expect(askThenDenySettings.handoff.receive.otherProjects).toBe("deny");
        expect(getHandoffProvenance(askThenDenySettings).receivePinned.otherProjects).toBe("deny");

        const denyThenAsk = makeProjectDir(`{ "handoff": { "receive": { "otherProjects": "ask" } } }`);
        writeRaw(denyThenAsk, "opencode.jsonc", pluginConfig(`{ "handoff": { "receive": { "otherProjects": "deny" } } }`));
        const denyThenAskSettings = loadSettings(denyThenAsk);
        expect(denyThenAskSettings.handoff.receive.otherProjects).toBe("deny");
        expect(getHandoffProvenance(denyThenAskSettings).receivePinned.otherProjects).toBe("deny");
      });
    });

    describe("a later project file cannot loosen an earlier tightening", () => {
      it("send.otherProjects: direct deny, .opencode allow -> deny (ignored grant names both files)", () => {
        const projectDir = makeProjectDir(`{ "handoff": { "send": { "otherProjects": "allow" } } }`);
        writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "handoff": { "send": { "otherProjects": "deny" } } }`));

        const settings = loadSettings(projectDir);

        expect(settings.handoff.send.otherProjects).toBe("deny");
        expect(getHandoffProvenance(settings).ignoredGrants).toEqual([
          {
            key: "handoff.send.otherProjects",
            path: dotOpencodeFile(projectDir),
            value: "allow",
            effective: "deny",
            effectiveFrom: directFile(projectDir),
          },
        ]);
      });

      it("send.sameProject: an 'ask' after a 'deny' is also looser and ignored", () => {
        const projectDir = makeProjectDir(`{ "handoff": { "send": { "sameProject": "ask" } } }`);
        writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "handoff": { "send": { "sameProject": "deny" } } }`));

        expect(loadSettings(projectDir).handoff.send.sameProject).toBe("deny");
        expect(warned("Ignoring handoff.send.sameProject")).toBe(true);
      });

      it("receive.sameProject: direct deny, .opencode allow -> deny", () => {
        const projectDir = makeProjectDir(`{ "handoff": { "receive": { "sameProject": "allow" } } }`);
        writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "handoff": { "receive": { "sameProject": "deny" } } }`));

        expect(loadSettings(projectDir).handoff.receive.sameProject).toBe("deny");
      });
    });

    describe("grant provenance: only the GLOBAL file grants", () => {
      const GRANTS = `{
        "crossProject": { "enabled": true, "tools": { "session_handoff": true } },
        "handoff": {
          "maxHops": 99,
          "askTimeoutMs": 999999,
          "send": { "otherProjects": "allow" },
          "receive": { "otherProjects": "allow", "allowList": ["prj_x"] }
        }
      }`;

      it("a grant in the direct project opencode.jsonc never takes effect", () => {
        const projectDir = makeProjectDir();
        writeRaw(projectDir, "opencode.jsonc", pluginConfig(GRANTS));

        expect(loadSettings(projectDir)).toEqual(DEFAULT_SETTINGS);
      });

      it("a grant in the project .opencode/opencode.jsonc never takes effect", () => {
        expect(loadSettings(makeProjectDir(GRANTS))).toEqual(DEFAULT_SETTINGS);
      });

      it("grants in both project files together never take effect", () => {
        const projectDir = makeProjectDir(GRANTS);
        writeRaw(projectDir, "opencode.jsonc", pluginConfig(GRANTS));

        expect(loadSettings(projectDir)).toEqual(DEFAULT_SETTINGS);
      });

      it("the same grants in the GLOBAL file do take effect (positive control)", () => {
        writeGlobalConfig(GRANTS);

        const settings = loadSettings(makeProjectDir());

        expect(settings.handoff).toEqual({
          maxHops: 99,
          askTimeoutMs: 999999,
          send: { sameProject: "allow", otherProjects: "allow" },
          receive: { sameProject: "allow", otherProjects: "allow", allowList: ["prj_x"] },
        });
        expect(isCrossProjectAllowed("session_handoff", settings)).toBe(true);
      });

      it("a project file cannot revoke nor extend what the global file granted, only narrow", () => {
        writeGlobalConfig(GRANTS);
        const projectDir = makeProjectDir(`{ "handoff": { "send": { "otherProjects": "ask" }, "receive": { "allowList": [] } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.send.otherProjects).toBe("ask");
        expect(settings.handoff.receive.allowList).toEqual(["prj_x"]);
      });
    });

    describe("no fallback to the legacy session-manager.jsonc", () => {
      const LEGACY = `{
        "handoff": {
          "send": { "otherProjects": "allow" },
          "receive": { "otherProjects": "allow", "allowList": ["prj_x"] },
          "askTimeoutMs": 1234
        }
      }`;

      it("a legacy global session-manager.jsonc yields defaults", () => {
        writeRaw(globalConfigDir(), "session-manager.jsonc", LEGACY);

        expect(loadSettings(makeProjectDir())).toEqual(DEFAULT_SETTINGS);
        expect(loadGlobalHandoffSettings()).toEqual(DEFAULT_SETTINGS.handoff);
        expect(warnings).toHaveLength(0);
      });

      it("a legacy project session-manager.jsonc (direct and .opencode) yields defaults", () => {
        const projectDir = makeProjectDir();
        writeRaw(projectDir, "session-manager.jsonc", `{ "handoff": { "send": { "sameProject": "deny" } } }`);
        writeRaw(join(projectDir, ".opencode"), "session-manager.jsonc", `{ "handoff": { "receive": { "sameProject": "deny" } } }`);

        expect(loadSettings(projectDir)).toEqual(DEFAULT_SETTINGS);
        expect(warnings).toHaveLength(0);
      });

      it("a legacy file does not even tighten alongside a real opencode.jsonc", () => {
        writeGlobalConfig(`{ "handoff": { "send": { "otherProjects": "allow" } } }`);
        writeRaw(globalConfigDir(), "session-manager.jsonc", `{ "handoff": { "send": { "otherProjects": "deny" } } }`);

        expect(loadSettings(makeProjectDir()).handoff.send.otherProjects).toBe("allow");
      });
    });

    describe("loadGlobalHandoffSettings (fail-closed receiver policy source)", () => {
      it("returns the defaults when there is no global file", () => {
        expect(loadGlobalHandoffSettings()).toEqual(DEFAULT_SETTINGS.handoff);
      });

      it("reads the global handoff block and nothing from project files", () => {
        writeGlobalConfig(`{ "handoff": { "receive": { "sameProject": "ask", "allowList": ["prj_a"] }, "askTimeoutMs": 1000 } }`);
        makeProjectDir(`{ "handoff": { "receive": { "sameProject": "deny" } } }`);

        const global = loadGlobalHandoffSettings();

        expect(global.receive).toEqual({ sameProject: "ask", otherProjects: "deny", allowList: ["prj_a"] });
        expect(global.askTimeoutMs).toBe(1000);
      });

      it("fails closed on an invalid global cell and on a non-object handoff", () => {
        writeGlobalConfig(`{ "handoff": { "receive": { "otherProjects": "nah" } } }`);
        expect(loadGlobalHandoffSettings().receive.otherProjects).toBe("deny");

        writeGlobalConfig(`{ "handoff": 7 }`);
        const global = loadGlobalHandoffSettings();
        expect(global.send).toEqual({ sameProject: "deny", otherProjects: "deny" });
        expect(global.receive).toEqual({ sameProject: "deny", otherProjects: "deny", allowList: [] });
      });

      it("returns the defaults for a syntactically broken global file", () => {
        writeGlobalConfig(`{ "handoff": { "receive": { "sameProject": "deny" `);

        expect(loadGlobalHandoffSettings()).toEqual(DEFAULT_SETTINGS.handoff);
      });

      it("is not cached: a changed global file is seen on the next call", () => {
        writeGlobalConfig(`{ "handoff": { "askTimeoutMs": 1000 } }`);
        expect(loadGlobalHandoffSettings().askTimeoutMs).toBe(1000);

        writeGlobalConfig(`{ "handoff": { "askTimeoutMs": 2000 } }`);
        expect(loadGlobalHandoffSettings().askTimeoutMs).toBe(2000);
      });
    });

    describe("lexical gate and link scan", () => {
      it("isSafeLocalAbsolutePath rejects UNC, device, NT-namespace, relative, NUL and dash paths", () => {
        for (const value of ["\\\\h\\s", "//h/s", "\\\\?\\C:\\x", "\\\\.\\x", "\\??\\C:\\x", "/??/x", "rel", "", "C:\\a\0b", "-C:\\x"]) {
          expect(isSafeLocalAbsolutePath(value), value).toBe(false);
        }
      });

      it("pathLinksAreLocal accepts existing and missing local paths, rejects unsafe strings", () => {
        const dir = makeTempDir("session-manager-links-");

        expect(pathLinksAreLocal(dir)).toBe(true);
        expect(pathLinksAreLocal(join(dir, "missing", "deeper"))).toBe(true);
        expect(pathLinksAreLocal("relative/path")).toBe(false);
        expect(pathLinksAreLocal("\\\\host\\share\\x")).toBe(false);
      });

      it("pathLinksAreLocal rejects a dangling junction and accepts a junction to a local directory", () => {
        const dir = makeTempDir("session-manager-links-");
        const real = join(dir, "real");
        mkdirSync(real);
        try {
          symlinkSync(real, join(dir, "good"), "junction");
          symlinkSync(join(dir, "gone"), join(dir, "dangling"), "junction");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EPERM") return;
          throw error;
        }

        expect(pathLinksAreLocal(join(dir, "good"))).toBe(true);
        expect(pathLinksAreLocal(join(dir, "dangling"))).toBe(false);
      });
    });
  });

  describe("loadLoggerSettings", () => {
    it("returns nothing when no file sets the logger keys", () => {
      expect(loadLoggerSettings(makeProjectDir())).toEqual({});
    });

    it("reads logLevel and logFile from the global file", () => {
      writeGlobalConfig(`{ "logLevel": "debug", "logFile": "global.log" }`);

      expect(loadLoggerSettings(makeProjectDir())).toEqual({ logLevel: "debug", logFile: "global.log" });
    });

    it("lets the project files lower the level and override logFile per key", () => {
      writeGlobalConfig(`{ "logLevel": "debug", "logFile": "global.log" }`);
      const projectDir = makeProjectDir(`{ "logLevel": "error" }`);
      writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "logLevel": "warn", "logFile": true }`));

      expect(loadLoggerSettings(projectDir)).toEqual({ logLevel: "error", logFile: true });
      expect(warnings.some((entry) => entry.includes("Ignoring logLevel"))).toBe(false);
    });

    it("ignores and warns about a project logLevel more verbose than the global one", () => {
      writeGlobalConfig(`{ "logLevel": "info" }`);
      const projectDir = makeProjectDir(`{ "logLevel": "debug" }`);

      expect(loadLoggerSettings(projectDir)).toEqual({ logLevel: "info" });
      const warning = warnings.find((entry) => entry.includes("Ignoring logLevel in a project opencode config"));
      expect(warning).toBeDefined();
      const extra = (JSON.parse(warning as string) as LogEntry).extra ?? {};
      expect(extra).toMatchObject({
        key: "logLevel",
        path: join(projectDir, ".opencode", "opencode.jsonc"),
        value: "debug",
        effective: "info",
        effectiveFrom: join(globalConfigDir(), "opencode.jsonc"),
      });
    });

    it("applies a project logLevel less verbose than the global one", () => {
      writeGlobalConfig(`{ "logLevel": "info" }`);

      expect(loadLoggerSettings(makeProjectDir(`{ "logLevel": "warn" }`))).toEqual({ logLevel: "warn" });
      expect(warnings.some((entry) => entry.includes("Ignoring logLevel"))).toBe(false);
    });

    it("accepts a project logLevel equal to the global one without a warning", () => {
      writeGlobalConfig(`{ "logLevel": "warn" }`);

      expect(loadLoggerSettings(makeProjectDir(`{ "logLevel": "warn" }`))).toEqual({ logLevel: "warn" });
      expect(warnings.some((entry) => entry.includes("Ignoring logLevel"))).toBe(false);
    });

    it("uses the default info as the baseline when the global file sets no level", () => {
      const projectDir = makeProjectDir(`{ "logLevel": "debug" }`);

      expect(loadLoggerSettings(projectDir)).toEqual({});
      const warning = warnings.find((entry) => entry.includes("Ignoring logLevel in a project opencode config"));
      expect(warning).toBeDefined();
      expect((JSON.parse(warning as string) as LogEntry).extra).toMatchObject({
        value: "debug",
        effective: "info",
        effectiveFrom: "default",
      });
      // Equal to the default baseline is fine.
      expect(loadLoggerSettings(makeProjectDir(`{ "logLevel": "info" }`))).toEqual({ logLevel: "info" });
    });

    it("never lets a later project file raise the level an earlier one lowered", () => {
      writeGlobalConfig(`{ "logLevel": "debug" }`);
      const projectDir = makeProjectDir(`{ "logLevel": "info" }`);
      writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "logLevel": "warn" }`));

      expect(loadLoggerSettings(projectDir)).toEqual({ logLevel: "warn" });
      expect(warnings.some((entry) => entry.includes("Ignoring logLevel in a project opencode config"))).toBe(true);
    });

    it("ignores an invalid project value and keeps the global one", () => {
      writeGlobalConfig(`{ "logLevel": "warn" }`);
      const projectDir = makeProjectDir(`{ "logLevel": "verbose", "logFile": 5 }`);

      expect(loadLoggerSettings(projectDir)).toEqual({ logLevel: "warn" });
    });

    it("never reads the legacy session-manager.jsonc", () => {
      const projectDir = makeProjectDir();
      writeRaw(join(projectDir, ".opencode"), "session-manager.jsonc", `{ "logLevel": "debug" }`);

      expect(loadLoggerSettings(projectDir)).toEqual({});
    });
  });

  describe("isCrossProjectAllowed", () => {
    it("is false when crossProject.enabled is false, even if the tool flag is true", () => {
      writeGlobalConfig(`{
        "crossProject": { "enabled": false, "tools": { "session_list": true } }
      }`);

      const settings = loadSettings(makeProjectDir());

      expect(settings.crossProject.tools.session_list).toBe(true);
      expect(isCrossProjectAllowed("session_list", settings)).toBe(false);
    });

    it("is false when enabled is true but the tool flag is false", () => {
      writeGlobalConfig(`{
        "crossProject": { "enabled": true, "tools": { "session_list": false } }
      }`);

      expect(isCrossProjectAllowed("session_list", loadSettings(makeProjectDir()))).toBe(false);
    });

    it("is true only when both switches are on (global file)", () => {
      writeGlobalConfig(`{
        "crossProject": { "enabled": true, "tools": { "session_list": true } }
      }`);

      const settings = loadSettings(makeProjectDir());

      expect(isCrossProjectAllowed("session_list", settings)).toBe(true);
      // Other tools stay denied.
      expect(isCrossProjectAllowed("session_delete", settings)).toBe(false);
    });

    it("is false when both switches are on only in the project file", () => {
      const projectDir = makeProjectDir(`{
        "crossProject": { "enabled": true, "tools": { "session_list": true } }
      }`);

      expect(isCrossProjectAllowed("session_list", loadSettings(projectDir))).toBe(false);
    });

    it("is false for an unknown tool name, even with cross-project enabled", () => {
      writeGlobalConfig(`{ "crossProject": { "enabled": true } }`);

      expect(isCrossProjectAllowed("session_nope", loadSettings(makeProjectDir()))).toBe(false);
    });
  });

  describe("crossProjectDeniedMessage", () => {
    it("names both switches the user has to flip", () => {
      const message = crossProjectDeniedMessage("session_list");

      expect(message).toContain("crossProject.enabled");
      expect(message).toContain("crossProject.tools.session_list");
      expect(message).toContain("opencode.jsonc plugins[].options");
    });

    it("points to the global file only", () => {
      const message = crossProjectDeniedMessage("session_list");

      expect(message).toContain("global ~/.config/opencode/opencode.jsonc");
      expect(message).toContain("can only narrow");
    });

    it("never names the legacy session-manager.jsonc file", () => {
      expect(crossProjectDeniedMessage("session_list")).not.toContain("session-manager.jsonc");
    });
  });

  describe("resolveExportDirectory", () => {
    it("resolves the relative default against the project directory", () => {
      const projectDir = makeProjectDir();
      const settings = loadSettings(projectDir);

      expect(resolveExportDirectory(settings, projectDir)).toBe(
        join(projectDir, ".opencode", "exports")
      );
    });

    it("resolves a relative configured path against the project directory", () => {
      const projectDir = makeProjectDir(`{ "export": { "directory": "build/transcripts" } }`);
      const settings = loadSettings(projectDir);

      expect(resolveExportDirectory(settings, projectDir)).toBe(
        join(projectDir, "build", "transcripts")
      );
    });

    // Fix round B2 (user decision): relative-inside-repo only, every tier.
    it("ignores an absolute GLOBAL path with a warning and resolves the default", () => {
      const absolute = join(tmpdir(), "session-manager-absolute-exports");
      writeGlobalConfig(`{ "export": { "directory": ${JSON.stringify(absolute)} } }`);
      const projectDir = makeProjectDir();
      const settings = loadSettings(projectDir);

      expect(settings.export.directory).toBe(".opencode/exports");
      expect(resolveExportDirectory(settings, projectDir)).toBe(join(projectDir, ".opencode", "exports"));
      const warning = warnings.find((entry) => entry.includes("Ignoring export.directory in a global opencode config"));
      expect(warning).toBeDefined();
      expect(warning).toContain("absolute path is not allowed");
    });

    it("ignores an absolute project path even when it lies inside the project", () => {
      const projectDir = makeProjectDir();
      const absolute = join(projectDir, "out", "exports");
      writeProjectConfig(projectDir, `{ "export": { "directory": ${JSON.stringify(absolute)} } }`);
      const settings = loadSettings(projectDir);

      expect(settings.export.directory).toBe(".opencode/exports");
      expect(resolveExportDirectory(settings, projectDir)).toBe(join(projectDir, ".opencode", "exports"));
      expect(
        warnings.some(
          (entry) =>
            entry.includes("Ignoring export.directory in a project opencode config") &&
            entry.includes("absolute path is not allowed")
        )
      ).toBe(true);
    });
  });

  /**
   * QA B2 Major: a project file (often committed) must not point an
   * unprompted same-project `session_export` outside the project.
   */
  describe("export.directory bound for project files", () => {
    it("ignores an absolute project path outside the project, with a warning", () => {
      const outside = join(makeTempDir("session-manager-outside-"), "agents");
      const projectDir = makeProjectDir(`{ "export": { "directory": ${JSON.stringify(outside)} } }`);

      const settings = loadSettings(projectDir);

      expect(settings.export.directory).toBe(".opencode/exports");
      expect(resolveExportDirectory(settings, projectDir)).toBe(join(projectDir, ".opencode", "exports"));
      const warning = warnings.find((entry) => entry.includes("Ignoring export.directory in a project opencode config"));
      expect(warning).toBeDefined();
      expect(warning).toContain("absolute path is not allowed");
    });

    it("ignores a relative project path that escapes with ../", () => {
      const projectDir = makeProjectDir(`{ "export": { "directory": "../../escape" } }`);

      expect(loadSettings(projectDir).export.directory).toBe(".opencode/exports");
      expect(warnings.some((entry) => entry.includes("resolves outside the project directory"))).toBe(true);
    });

    it("ignores an escaping direct-file value too, and keeps the global value", () => {
      writeGlobalConfig(`{ "export": { "directory": "global-exports" } }`);
      const projectDir = makeProjectDir();
      writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "export": { "directory": "../x" } }`));

      expect(loadSettings(projectDir).export.directory).toBe("global-exports");
    });

    // The load-time gate is lexical only (no I/O); a path through a
    // junction is refused at write time by assertNoLinksBelow.
    it("keeps a lexically-inside project path through a junction, and the write-time guard refuses it", () => {
      const outside = makeTempDir("session-manager-link-target-");
      const projectDir = makeProjectDir();
      try {
        symlinkSync(outside, join(projectDir, "link"), "junction");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EPERM") return; // no link privilege: skip
        throw error;
      }
      writeProjectConfig(projectDir, `{ "export": { "directory": "link/exports" } }`);

      const settings = loadSettings(projectDir);
      expect(settings.export.directory).toBe("link/exports");
      expect(() => assertNoLinksBelow(projectDir, resolveExportDirectory(settings, projectDir))).toThrow(
        "symlink/junction"
      );
    });

    // QA B2 re-check Major 1: no filesystem canonicalisation (SMB/NTLM leak)
    // may run on a UNC or device path before it is rejected.
    it.each([
      "\\\\attacker.invalid\\share\\exports",
      "//attacker.invalid/share/exports",
      "\\\\?\\C:\\exports",
      "\\\\.\\pipe\\exports",
    ])("rejects the UNC/device project value %s without realpath", (value) => {
      const realpathSpy = vi.spyOn(realpathSync, "native");
      const projectDir = makeProjectDir(`{ "export": { "directory": ${JSON.stringify(value)} } }`);

      expect(loadSettings(projectDir).export.directory).toBe(".opencode/exports");
      expect(warnings.some((entry) => entry.includes("UNC or device path is not allowed"))).toBe(true);
      const touchedRemote = realpathSpy.mock.calls.some(([arg]) => /^[\\/]{2}/.test(String(arg)));
      expect(touchedRemote).toBe(false);
    });

    // QA security re-check Minor 3: reserved device names and alternate data
    // streams in a project export.directory are rejected lexically.
    it.each([
      ".opencode/CON",
      ".opencode/exports/nul.log",
      "exports:hidden",
      ".opencode/com1/out",
      ".opencode/con .log",
      "nul  .txt",
      "COM\u00b9",
      "out/LPT\u00b3",
      "CONIN$",
      ".opencode/CONOUT$",
    ])(
      "rejects the reserved/ADS project value %s without realpath, keeps the default",
      (value) => {
        const realpathSpy = vi.spyOn(realpathSync, "native");
        const projectDir = makeProjectDir(`{ "export": { "directory": ${JSON.stringify(value)} } }`);

        expect(loadSettings(projectDir).export.directory).toBe(".opencode/exports");
        expect(warnings.some((entry) => entry.includes("resolves outside the project directory"))).toBe(true);
        expect(realpathSpy).not.toHaveBeenCalled();
      }
    );
  });

  /**
   * Fix round B2 (user decision): `export.directory` is relative-inside-repo
   * only, from EVERY tier. No tier is trusted to point anywhere; a rejected
   * value falls back to the next valid tier, else the default.
   */
  describe("export.directory policy for every tier", () => {
    it("keeps a relative global value inside the project (still checked at write time)", () => {
      writeGlobalConfig(`{ "export": { "directory": "global-exports" } }`);
      const projectDir = makeProjectDir();

      const settings = loadSettings(projectDir);
      expect(settings.export.directory).toBe("global-exports");
      expect(resolveExportDirectory(settings, projectDir)).toBe(join(projectDir, "global-exports"));
      expect(warnings).toHaveLength(0);
    });

    it("ignores a relative global value that escapes with ../, with a warning naming the tier", () => {
      writeGlobalConfig(`{ "export": { "directory": "../escape" } }`);

      expect(loadSettings(makeProjectDir()).export.directory).toBe(".opencode/exports");
      expect(
        warnings.some(
          (entry) =>
            entry.includes("Ignoring export.directory in a global opencode config") &&
            entry.includes("resolves outside the project directory")
        )
      ).toBe(true);
    });

    it.each(["~/exports", "~", "~user/exports"])("ignores the global value %s: ~ is not expanded", (value) => {
      writeGlobalConfig(`{ "export": { "directory": ${JSON.stringify(value)} } }`);

      expect(loadSettings(makeProjectDir()).export.directory).toBe(".opencode/exports");
      const warning = warnings.find((entry) => entry.includes("Ignoring export.directory in a global opencode config"));
      expect(warning).toBeDefined();
      expect(warning).toContain("is not expanded");
    });

    it("ignores ~ in a project value too", () => {
      const projectDir = makeProjectDir(`{ "export": { "directory": "~/exports" } }`);

      expect(loadSettings(projectDir).export.directory).toBe(".opencode/exports");
      expect(warnings.some((entry) => entry.includes("is not expanded"))).toBe(true);
    });

    it.each(["C:\\exports", "c:exports", "/etc/exports", "\\exports"])(
      "ignores the drive-letter/absolute global value %s",
      (value) => {
        writeGlobalConfig(`{ "export": { "directory": ${JSON.stringify(value)} } }`);

        expect(loadSettings(makeProjectDir()).export.directory).toBe(".opencode/exports");
        expect(warnings.some((entry) => entry.includes("Ignoring export.directory in a global opencode config"))).toBe(
          true
        );
      }
    );

    it.each(["\\\\attacker.invalid\\share", "//attacker.invalid/share", "\\\\?\\C:\\x", "\\\\.\\pipe\\x"])(
      "ignores the UNC/device global value %s without realpath",
      (value) => {
        const realpathSpy = vi.spyOn(realpathSync, "native");
        writeGlobalConfig(`{ "export": { "directory": ${JSON.stringify(value)} } }`);

        expect(loadSettings(makeProjectDir()).export.directory).toBe(".opencode/exports");
        expect(warnings.some((entry) => entry.includes("UNC or device path is not allowed"))).toBe(true);
        expect(realpathSpy).not.toHaveBeenCalled();
      }
    );

    it("falls back to a valid global value when the project value is absolute", () => {
      writeGlobalConfig(`{ "export": { "directory": "global-exports" } }`);
      const projectDir = makeProjectDir();
      writeProjectConfig(projectDir, `{ "export": { "directory": ${JSON.stringify(join(projectDir, "abs"))} } }`);

      expect(loadSettings(projectDir).export.directory).toBe("global-exports");
    });

    it("lets a valid project value override a rejected global one", () => {
      writeGlobalConfig(`{ "export": { "directory": ${JSON.stringify(join(tmpdir(), "anywhere"))} } }`);
      const projectDir = makeProjectDir(`{ "export": { "directory": "project-exports" } }`);

      expect(loadSettings(projectDir).export.directory).toBe("project-exports");
      expect(warnings.some((entry) => entry.includes("in a global opencode config"))).toBe(true);
    });

    it("accepts the project directory itself (.)", () => {
      const projectDir = makeProjectDir(`{ "export": { "directory": "." } }`);

      expect(loadSettings(projectDir).export.directory).toBe(".");
      expect(warnings).toHaveLength(0);
    });
  });

  describe("isWithinDirectory", () => {
    it("rejects UNC and device paths lexically, without realpath", () => {
      const parent = makeTempDir("session-manager-within-");
      const realpathSpy = vi.spyOn(realpathSync, "native");

      for (const child of [
        "\\\\attacker.invalid\\s\\x.log",
        "//attacker.invalid/s/x.log",
        "\\\\?\\C:\\x.log",
        "\\\\.\\C:\\x.log",
      ]) {
        expect(isWithinDirectory(child, parent, false)).toBe(false);
      }
      expect(realpathSpy).not.toHaveBeenCalled();
    });

    it("rejects a lexical escape without realpath", () => {
      const parent = makeTempDir("session-manager-within-");
      const realpathSpy = vi.spyOn(realpathSync, "native");

      expect(isWithinDirectory(join(parent, "..", "other", "x.log"), parent, false)).toBe(false);
      expect(realpathSpy).not.toHaveBeenCalled();
    });

    // QA security re-check Minor 3: a Win32 reserved device name or an NTFS
    // alternate data stream below the root is rejected lexically, before
    // any filesystem access (canonicalPath would fall back to the lexical
    // form when realpath throws and accept it).
    it.each([
      "CON",
      "con.log",
      "PRN",
      "prn.txt",
      "AUX",
      "aux.log",
      "NUL",
      "nul.tmp",
      "COM1",
      "com9.log",
      "LPT1",
      "lpt9.txt",
      // Fix round B2: Win32 strips trailing spaces/dots, superscript ports,
      // console devices.
      "con .log",
      "nul  .txt",
      "CON.",
      "aux .",
      "COM\u00b9",
      "com\u00b2.log",
      "COM\u00b3",
      "LPT\u00b9",
      "lpt\u00b2.txt",
      "LPT\u00b3",
      "CONIN$",
      "conout$",
      "CONOUT$.log",
      join("CON", "x.log"),
      join("logs", "NUL", "x.log"),
      "x.log:hidden",
      "x.log:$DATA",
      join("a:b", "x.log"),
      join("logs", "c:d.log"),
    ])("rejects the reserved name or alternate data stream %s below the root, without realpath", (tail) => {
      const parent = makeTempDir("session-manager-within-");
      const realpathSpy = vi.spyOn(realpathSync, "native");

      expect(isWithinDirectory(join(parent, ".opencode", tail), parent, false)).toBe(false);
      expect(isWithinDirectory(join(parent, ".opencode", tail), join(parent, ".opencode"), false)).toBe(false);
      expect(realpathSpy).not.toHaveBeenCalled();
    });

    it.each(["console.log", "nul2", "COM0", "lpt0.txt", "aux-data", "prn_x", "con-fig.log", "..foo", "conin", "COM\u2074", "conin$x"])(
      "accepts the non-reserved name %s below the root",
      (tail) => {
        const parent = makeTempDir("session-manager-within-");

        expect(isWithinDirectory(join(parent, ".opencode", tail), parent, false)).toBe(true);
      }
    );

    // QA B2 re-check Minor 3: a junction to a missing target must not pass.
    it("rejects a path through a dangling junction", () => {
      const parent = makeTempDir("session-manager-within-");
      const missing = join(makeTempDir("session-manager-link-target-"), "missing");
      try {
        symlinkSync(missing, join(parent, "dangling"), "junction");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EPERM") return; // no link privilege: skip
        throw error;
      }

      expect(isWithinDirectory(join(parent, "dangling", "x.log"), parent, false)).toBe(false);
      expect(isWithinDirectory(join(parent, "dangling"), parent, false)).toBe(false);
    });

    it("accepts a path through a junction that stays inside the parent", () => {
      const parent = makeTempDir("session-manager-within-");
      mkdirSync(join(parent, "real"));
      symlinkSync(join(parent, "real"), join(parent, "link"), "junction");

      expect(isWithinDirectory(join(parent, "link", "x.log"), parent, false)).toBe(true);
    });

    it("accepts a child, rejects a sibling and ../ escapes", () => {
      const parent = makeTempDir("session-manager-within-");

      expect(isWithinDirectory(join(parent, "a", "b"), parent, false)).toBe(true);
      expect(isWithinDirectory(join(parent, "..", "other"), parent, false)).toBe(false);
      expect(isWithinDirectory(`${parent}-sibling`, parent, false)).toBe(false);
    });

    it("honours allowEqual", () => {
      const parent = makeTempDir("session-manager-within-");

      expect(isWithinDirectory(parent, parent, true)).toBe(true);
      expect(isWithinDirectory(parent, parent, false)).toBe(false);
    });

    it("rejects a path that leaves the parent through a junction", () => {
      const outside = makeTempDir("session-manager-link-target-");
      const parent = makeTempDir("session-manager-within-");
      symlinkSync(outside, join(parent, "link"), "junction");

      expect(isWithinDirectory(join(parent, "link", "file.log"), parent, false)).toBe(false);
    });
  });

  // QA security (B2): a project-controlled subfolder (`.opencode`) is only a
  // trusted root when it lies inside the canonical project directory.
  describe("isProjectSubdirectoryTrusted / isWithinProjectSubdirectory", () => {
    it("trusts a missing or real .opencode and accepts a path below it", () => {
      const project = makeTempDir("session-manager-project-");

      expect(isProjectSubdirectoryTrusted(project, ".opencode")).toBe(true);
      expect(isWithinProjectSubdirectory(join(project, ".opencode", "x.log"), project, ".opencode")).toBe(true);

      mkdirSync(join(project, ".opencode"));
      expect(isProjectSubdirectoryTrusted(project, ".opencode")).toBe(true);
      expect(isWithinProjectSubdirectory(join(project, ".opencode", "logs", "x.log"), project, ".opencode")).toBe(true);
    });

    it("rejects a path in the project but outside the subfolder, and the subfolder itself", () => {
      const project = makeTempDir("session-manager-project-");

      expect(isWithinProjectSubdirectory(join(project, "x.log"), project, ".opencode")).toBe(false);
      expect(isWithinProjectSubdirectory(join(project, ".opencode"), project, ".opencode")).toBe(false);
      expect(isWithinProjectSubdirectory(join(project, ".opencode-sibling", "x.log"), project, ".opencode")).toBe(false);
    });

    it("distrusts .opencode when it is a junction outside the project, even for a path right below it", () => {
      const outside = makeTempDir("session-manager-link-target-");
      const project = makeTempDir("session-manager-project-");
      try {
        symlinkSync(outside, join(project, ".opencode"), "junction");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EPERM") return; // no link privilege: skip
        throw error;
      }

      expect(isProjectSubdirectoryTrusted(project, ".opencode")).toBe(false);
      expect(isWithinProjectSubdirectory(join(project, ".opencode", "AGENTS.md"), project, ".opencode")).toBe(false);
      // The canonicalised `.opencode` alone would have accepted it:
      expect(isWithinDirectory(join(project, ".opencode", "AGENTS.md"), join(project, ".opencode"), false)).toBe(true);
    });

    it("still trusts .opencode when it is a junction that stays inside the project", () => {
      const project = makeTempDir("session-manager-project-");
      mkdirSync(join(project, "real"));
      try {
        symlinkSync(join(project, "real"), join(project, ".opencode"), "junction");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EPERM") return; // no link privilege: skip
        throw error;
      }

      expect(isProjectSubdirectoryTrusted(project, ".opencode")).toBe(true);
      expect(isWithinProjectSubdirectory(join(project, ".opencode", "x.log"), project, ".opencode")).toBe(true);
    });
  });

  describe("cache", () => {
    it("does not re-read the config file for the same directory", () => {
      const projectDir = makeProjectDir(`{ "export": { "directory": "first" } }`);

      const first = loadSettings(projectDir);
      expect(first.export.directory).toBe("first");

      writeProjectConfig(projectDir, `{ "export": { "directory": "second" } }`);

      const second = loadSettings(projectDir);
      expect(second.export.directory).toBe("first");
      expect(second).toBe(first); // same cached instance
    });

    it("re-reads after resetSettingsCache()", () => {
      const projectDir = makeProjectDir(`{ "export": { "directory": "first" } }`);
      loadSettings(projectDir);

      writeProjectConfig(projectDir, `{ "export": { "directory": "second" } }`);
      resetSettingsCache();

      expect(loadSettings(projectDir).export.directory).toBe("second");
    });

    it("caches per directory, so two projects keep their own settings", () => {
      const projectA = makeProjectDir(`{ "export": { "directory": "a-exports" } }`);
      const projectB = makeProjectDir(`{ "export": { "directory": "b-exports" } }`);

      expect(loadSettings(projectA).export.directory).toBe("a-exports");
      expect(loadSettings(projectB).export.directory).toBe("b-exports");
      expect(loadSettings(projectA).export.directory).toBe("a-exports");
    });
  });
});
