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
 * Isolation: the global config path is resolved from HOME/USERPROFILE at call
 * time, so every test redirects both env vars at a throwaway temp dir. The real
 * `~/.config/opencode/session-manager.jsonc` is never read (nor written).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { configureLogger, resetLogger, type LogEntry, type LogSink } from "../../src/runtime/logger";
import {
  crossProjectDeniedMessage,
  isCrossProjectAllowed,
  loadSettings,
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
  handoff: { maxHops: 3 },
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

  /** Write the global `~/.config/opencode/session-manager.jsonc` inside the fake home. */
  function writeGlobalConfig(content: string): void {
    const dir = join(homeDir, ".config", "opencode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "session-manager.jsonc"), content, "utf8");
  }

  /** Fresh project dir, optionally with `.opencode/session-manager.jsonc`. */
  function makeProjectDir(content?: string): string {
    const dir = makeTempDir("session-manager-project-");
    if (content !== undefined) {
      writeProjectConfig(dir, content);
    }
    return dir;
  }

  function writeProjectConfig(directory: string, content: string): void {
    const dir = join(directory, ".opencode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "session-manager.jsonc"), content, "utf8");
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
      const projectDir = makeProjectDir(`[1, 2, 3]`);

      expect(loadSettings(projectDir)).toEqual(DEFAULT_SETTINGS);
      expect(warnings.some((entry) => entry.includes("not a JSON object"))).toBe(true);
    });

    it("treats an empty file as no settings, without warning", () => {
      const projectDir = makeProjectDir("");

      expect(loadSettings(projectDir)).toEqual(DEFAULT_SETTINGS);
      expect(warnings).toHaveLength(0);
    });

    it("treats a whitespace-only file as no settings, without warning", () => {
      const projectDir = makeProjectDir("\n   \n\t\n");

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

      expect(settings.handoff).toEqual({ maxHops: 3 });
      expect(warnings).toHaveLength(0);
    });

    it("takes the global value when no project file exists", () => {
      writeGlobalConfig(`{ "handoff": { "maxHops": 5 } }`);

      expect(loadSettings(makeProjectDir()).handoff.maxHops).toBe(5);
    });

    it("takes the project value when no global file exists", () => {
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": 7 } }`);

      expect(loadSettings(projectDir).handoff.maxHops).toBe(7);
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
    ])("rejects %s at the schema and falls back to 3", (_label, value) => {
      // `z.number().int().min(0)` fails, so the WHOLE merged object is replaced
      // by schema defaults — the loader's documented fail-closed path.
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": ${value} } }`);

      const settings = loadSettings(projectDir);

      expect(settings.handoff.maxHops).toBe(3);
      expect(
        warnings.some((entry) => entry.includes("Invalid session-manager settings after merge"))
      ).toBe(true);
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

    it("does not let a global maxHops survive an invalid project maxHops", () => {
      writeGlobalConfig(`{ "handoff": { "maxHops": 9 } }`);
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": -4 } }`);

      // The project value wins the merge, then fails the schema, so the whole
      // settings object resets — the global 9 does NOT leak through.
      expect(loadSettings(projectDir).handoff.maxHops).toBe(3);
    });

    it("also resets crossProject when an invalid maxHops fails the schema", () => {
      // Documented consequence of the whole-object fallback: it is fail-closed
      // in the only direction that matters — access is narrowed, never widened.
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
        "handoff": { "maxHops": 4, "maxDepth": 99, "enabled": false }
      }`);

      const settings = loadSettings(projectDir);

      expect(settings.handoff.maxHops).toBe(4);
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
      expect(message).toContain("session-manager.jsonc");
    });

    it("points to the global file only", () => {
      const message = crossProjectDeniedMessage("session_list");

      expect(message).toContain("global ~/.config/opencode/session-manager.jsonc");
      expect(message).toContain("can only narrow");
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

    it("returns an absolute configured path unchanged", () => {
      const absolute = join(tmpdir(), "session-manager-absolute-exports");
      const projectDir = makeProjectDir(
        `{ "export": { "directory": ${JSON.stringify(absolute)} } }`
      );
      const settings = loadSettings(projectDir);

      expect(resolveExportDirectory(settings, projectDir)).toBe(absolute);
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
