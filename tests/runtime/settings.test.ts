/**
 * Settings tests (Phase 2a) — `src/runtime/settings.ts`.
 *
 * Covers the loader contract:
 * - defaults when nothing is configured
 * - the `permissions` / `policies` model (Epic A, PLAN_project_receive_grants.md):
 *   permissions = later tier wins (a project may override and grant),
 *   policies = floors combined stricter-wins (never loosened), flat keys
 *   kept for one release (global flat = permissions, project flat = policy)
 * - the admin (managed) tier through the injected directory
 * - `crossProject.tools` merges key-by-key, never wholesale
 * - malformed / empty files are non-fatal and NEVER widen access
 * - unknown keys are warned about and ignored
 * - `isCrossProjectAllowed`, `resolveExportDirectory`, cache behaviour
 *
 * - sources (ADR 0009): `plugins[].options` of this package in the global
 *   and project `opencode.jsonc`, never the legacy `session-manager.jsonc`
 *
 * Isolation: the global config path is resolved from `os.homedir()`
 * (HOME/USERPROFILE) at call time, so every test redirects both env vars at a
 * throwaway temp dir. The real `~/.config/opencode/opencode.jsonc` is never
 * read (nor written). The admin tier is switched off (`setAdminConfigDirForTests(null)`)
 * before each test; admin cases inject a temp directory. The real
 * `%ProgramData%\opencode` is never read.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Pass-through wrapper of `fs.statSync` so one cache test can make `stat`
 * fail for chosen paths (the settings cache fingerprint stats the tier files).
 * `statFailure` is `null` (real behaviour) except inside that test.
 */
const fsHook = vi.hoisted(() => ({
  statFailure: null as null | ((path: string) => NodeJS.ErrnoException | null),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    statSync: ((path: Parameters<typeof actual.statSync>[0], options?: Parameters<typeof actual.statSync>[1]) => {
      const failure = fsHook.statFailure?.(String(path)) ?? null;
      if (failure !== null) {
        throw failure;
      }
      return actual.statSync(path, options as never);
    }) as typeof actual.statSync,
  };
});

import { CAN_CREATE_JUNCTION } from "../link-support";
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
  setAdminConfigDirForTests,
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
      session_archive: false,
      session_unarchive: false,
      session_notify: false,
      session_permissions: false,
    },
  },
  export: { directory: ".opencode/exports" },
  handoff: {
    maxHops: 3,
    // A4: the default send.otherProjects is `deny` now (BREAKING, was `ask`).
    send: { sameProject: "allow", otherProjects: "deny" },
    receive: { sameProject: "allow", otherProjects: "deny", allowList: [], blockList: [] },
    askTimeoutMs: 300000,
    nonGitTargets: "deny",
  },
};

// Restore the platform admin directory once this file is done (the module is
// isolated per test file; nothing else reads it).
afterAll(() => {
  setAdminConfigDirForTests(undefined);
});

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

  /** The injected admin directory of the current test, `null` while the admin tier is off. */
  let adminDir: string | null;

  /**
   * Write the admin `opencode.jsonc` (plugin options) into a temp directory
   * injected through `setAdminConfigDirForTests` (created on first use).
   */
  function writeAdminConfig(options: string): void {
    writeAdminRaw(pluginConfig(options));
  }

  /** Write raw (possibly broken) text as the admin `opencode.jsonc`. */
  function writeAdminRaw(content: string): void {
    if (adminDir === null) {
      adminDir = makeTempDir("session-manager-admin-");
      setAdminConfigDirForTests(adminDir);
    }
    writeRaw(adminDir, "opencode.jsonc", content);
  }

  beforeEach(() => {
    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;

    // No admin tier unless a test injects a directory: the real
    // %ProgramData%\opencode (or /etc/opencode) must never influence a test.
    adminDir = null;
    setAdminConfigDirForTests(null);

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

    fsHook.statFailure = null;
    // Keep the admin tier off between tests (never fall back to the real directory).
    setAdminConfigDirForTests(null);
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
      // A4: written with the `permissions` section; flat handoff keys would add
      // a deprecation warning (the flat maxHops case is covered in handoff.maxHops).
      const projectDir = makeProjectDir(`{
        "permissions": { "export": { "directory": "project-exports" }, "handoff": { "maxHops": 2 } }
      }`);

      const settings = loadSettings(projectDir);

      expect(settings.export.directory).toBe("project-exports");
      expect(settings.handoff.maxHops).toBe(2);
      expect(warnings).toHaveLength(0);
    });

    it("a FLAT project crossProject grant is read as a policy: it cannot enable access (ignored grant + warning)", () => {
      const projectDir = makeProjectDir(`{
        "crossProject": { "enabled": true, "tools": { "session_export": true, "session_list": true } },
        "export": { "directory": "project-exports" }
      }`);

      const settings = loadSettings(projectDir);

      expect(settings.crossProject).toEqual(DEFAULT_SETTINGS.crossProject);
      expect(isCrossProjectAllowed("session_export", settings)).toBe(false);
      expect(settings.export.directory).toBe("project-exports");
      // A4: the "only honored from the global file" text is gone; a flat
      // project key is a tighten-only policy (assumption 10).
      expect(warnings.some((entry) => entry.includes("only honored from the global file"))).toBe(false);
      expect(getHandoffProvenance(settings).ignoredGrants.map((grant) => grant.key)).toEqual(
        expect.arrayContaining(["crossProject.enabled", "crossProject.tools.session_export", "crossProject.tools.session_list"])
      );
      for (const key of ["crossProject.enabled", "crossProject.tools.session_export", "crossProject.tools.session_list"]) {
        const warning = warnings.find((entry) => entry.includes(`Ignoring ${key} in a project opencode config`));
        expect(warning, key).toBeDefined();
        expect(warning).toContain("may only tighten");
      }
    });

    it("a project permissions.crossProject section CAN enable access (self-grant, honored without a policy floor)", () => {
      // A4: new rule (assumption 5 and 9); the old "project can only narrow" is gone.
      const projectDir = makeProjectDir(`{
        "permissions": { "crossProject": { "enabled": true, "tools": { "session_export": true, "session_list": true } } }
      }`);

      const settings = loadSettings(projectDir);

      expect(settings.crossProject.enabled).toBe(true);
      expect(isCrossProjectAllowed("session_export", settings)).toBe(true);
      expect(isCrossProjectAllowed("session_list", settings)).toBe(true);
      expect(isCrossProjectAllowed("session_delete", settings)).toBe(false);
      expect(warnings).toHaveLength(0);
    });

    it("cannot add a flat tool grant on top of a global enable", () => {
      writeGlobalConfig(`{ "crossProject": { "enabled": true, "tools": { "session_list": true } } }`);
      const projectDir = makeProjectDir(`{ "crossProject": { "tools": { "session_delete": true } } }`);

      const settings = loadSettings(projectDir);

      expect(isCrossProjectAllowed("session_list", settings)).toBe(true);
      expect(isCrossProjectAllowed("session_delete", settings)).toBe(false);
      expect(warnings.some((entry) => entry.includes("crossProject.tools.session_delete"))).toBe(true);
    });

    it("can add a tool grant on top of a global enable through the permissions section", () => {
      writeGlobalConfig(`{ "permissions": { "crossProject": { "enabled": true, "tools": { "session_list": true } } } }`);
      const projectDir = makeProjectDir(`{ "permissions": { "crossProject": { "tools": { "session_delete": true } } } }`);

      const settings = loadSettings(projectDir);

      expect(isCrossProjectAllowed("session_list", settings)).toBe(true);
      expect(isCrossProjectAllowed("session_delete", settings)).toBe(true);
    });

    it("can narrow with a policy: disable a tool the global file granted", () => {
      // A4: written with `policies` (flat keys would add a deprecation warning).
      writeGlobalConfig(`{
        "permissions": { "crossProject": { "enabled": true, "tools": { "session_list": true, "session_search": true } } }
      }`);
      const projectDir = makeProjectDir(`{ "policies": { "crossProject": { "tools": { "session_search": false } } } }`);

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

    it("does NOT let a flat project key enable what the global file disabled", () => {
      writeGlobalConfig(`{ "crossProject": { "enabled": false } }`);
      const projectDir = makeProjectDir(`{ "crossProject": { "enabled": true } }`);

      expect(loadSettings(projectDir).crossProject.enabled).toBe(false);
      // A4: new warning text (a flat project key is a tighten-only policy).
      expect(
        warnings.some((entry) => entry.includes("Ignoring crossProject.enabled in a project opencode config: a flat project key is read as a policy"))
      ).toBe(true);
    });

    it("DOES let a project permissions section enable what the global permissions disabled (no policy floor)", () => {
      // A4: project permissions override global permissions (assumption 5).
      writeGlobalConfig(`{ "crossProject": { "enabled": false } }`);
      const projectDir = makeProjectDir(`{ "permissions": { "crossProject": { "enabled": true } } }`);

      expect(loadSettings(projectDir).crossProject.enabled).toBe(true);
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
      // A4: written in the `permissions` section; a flat logLevel is a
      // deprecated flat key and would add one warning.
      const projectDir = makeProjectDir(`{
        "$schema": "./session-manager.schema.json",
        "permissions": { "logLevel": "debug", "logFile": true, "crossProject": { "enabled": false } }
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
   *
   * A4 rewrite (permissions / policies model): a FLAT project key is a
   * policy (tighten-only, an invalid value fails closed to the strictest
   * value 0); a project `permissions` value overrides; a project `policies`
   * value only tightens. Flat keys add one deprecation warning per file, so
   * the "no warning" tests use the section syntax.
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

    it("takes a lower project policy when no global file exists", () => {
      const projectDir = makeProjectDir(`{ "policies": { "handoff": { "maxHops": 2 } } }`);

      expect(loadSettings(projectDir).handoff.maxHops).toBe(2);
      expect(warnings).toHaveLength(0);
    });

    it("takes a lower FLAT project value too (deprecated: one warning)", () => {
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": 2 } }`);

      expect(loadSettings(projectDir).handoff.maxHops).toBe(2);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("Deprecated flat session-manager keys");
    });

    it("ignores a flat project value above the default cap, records it and warns", () => {
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": 7 } }`);

      const settings = loadSettings(projectDir);

      expect(settings.handoff.maxHops).toBe(3);
      // A4: new warning text ("may only lower the hop cap" is gone).
      expect(
        warnings.some((entry) =>
          entry.includes("Ignoring handoff.maxHops in a project opencode config: a flat project key is read as a policy and may only tighten")
        )
      ).toBe(true);
      expect(getHandoffProvenance(settings).ignoredGrants).toMatchObject([
        { key: "handoff.maxHops", value: "7", effective: "3", effectiveFrom: "default" },
      ]);
    });

    it("a project policies value above the default cap changes nothing, silently", () => {
      const projectDir = makeProjectDir(`{ "policies": { "handoff": { "maxHops": 7 } } }`);

      const settings = loadSettings(projectDir);

      expect(settings.handoff.maxHops).toBe(3);
      expect(getHandoffProvenance(settings).ignoredGrants).toEqual([]);
      expect(warnings).toHaveLength(0);
    });

    it("a project permissions value above the default cap RAISES it (project permissions override)", () => {
      // A4: used to be ignored with a warning; assumption 5.
      const projectDir = makeProjectDir(`{ "permissions": { "handoff": { "maxHops": 7 } } }`);

      expect(loadSettings(projectDir).handoff.maxHops).toBe(7);
      expect(warnings).toHaveLength(0);
    });

    it("ignores a flat project value above the global cap, with a warning", () => {
      writeGlobalConfig(`{ "handoff": { "maxHops": 5 } }`);
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": 50 } }`);

      expect(loadSettings(projectDir).handoff.maxHops).toBe(5);
      expect(warnings.some((entry) => entry.includes("Ignoring handoff.maxHops in a project opencode config"))).toBe(true);
    });

    it("accepts a project policy equal to the global cap, without a warning", () => {
      writeGlobalConfig(`{ "permissions": { "handoff": { "maxHops": 5 } } }`);
      const projectDir = makeProjectDir(`{ "policies": { "handoff": { "maxHops": 5 } } }`);

      expect(loadSettings(projectDir).handoff.maxHops).toBe(5);
      expect(warnings).toHaveLength(0);
    });

    it("lets the global file raise the cap above the default", () => {
      writeGlobalConfig(`{ "handoff": { "maxHops": 10 } }`);
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": 8 } }`);

      expect(loadSettings(projectDir).handoff.maxHops).toBe(8);
    });

    it("keeps a direct-file flat lowering when .opencode/opencode.jsonc tries to raise it back", () => {
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": 2 } }`);
      writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "handoff": { "maxHops": 1 } }`));

      expect(loadSettings(projectDir).handoff.maxHops).toBe(1);
      expect(warnings.some((entry) => entry.includes("Ignoring handoff.maxHops in a project opencode config"))).toBe(true);
    });

    it("keeps a direct-file policies lowering when .opencode permissions try to raise it back", () => {
      const projectDir = makeProjectDir(`{ "permissions": { "handoff": { "maxHops": 9 } } }`);
      writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "policies": { "handoff": { "maxHops": 1 } } }`));

      expect(loadSettings(projectDir).handoff.maxHops).toBe(1);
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
      const projectDir = makeProjectDir(`{ "policies": { "handoff": { "maxHops": 0 } } }`);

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

    const INVALID_NUMBERS: Array<[string, string]> = [
      ["a negative number", "-1"],
      ["a fractional number", "2.5"],
      ["a huge fractional number", "99.5"],
      ["an out-of-range exponent (Infinity)", "1e400"],
    ];

    // A4: a flat project key is a policy, and an invalid policy value fails
    // closed to the strictest value (0). It used to be dropped, keeping 3.
    it.each(INVALID_NUMBERS)("fails closed to 0 on a flat project value that is %s, with a warning", (_label, value) => {
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": ${value} } }`);

      const settings = loadSettings(projectDir);

      expect(settings.handoff.maxHops).toBe(0);
      expect(
        warnings.some((entry) =>
          entry.includes("Invalid handoff.maxHops in a project opencode config: not a non-negative integer; failing closed to 0")
        )
      ).toBe(true);
      expect(warnings.some((entry) => entry.includes("Invalid session-manager settings after merge"))).toBe(false);
    });

    it.each(INVALID_NUMBERS)("fails closed to 0 on a project policies value that is %s", (_label, value) => {
      const projectDir = makeProjectDir(`{ "policies": { "handoff": { "maxHops": ${value} } } }`);

      expect(loadSettings(projectDir).handoff.maxHops).toBe(0);
      expect(warnings.some((entry) => entry.includes("Invalid policies.handoff.maxHops in a project opencode config"))).toBe(true);
    });

    it.each(INVALID_NUMBERS)("ignores a project permissions value that is %s and keeps the default 3", (_label, value) => {
      // A permissions value is never fail-closed for a count key: it is ignored.
      const projectDir = makeProjectDir(`{ "permissions": { "handoff": { "maxHops": ${value} } } }`);

      expect(loadSettings(projectDir).handoff.maxHops).toBe(3);
      expect(
        warnings.some((entry) =>
          entry.includes("Invalid permissions.handoff.maxHops in a project opencode config: not a non-negative integer; ignoring it")
        )
      ).toBe(true);
    });

    it.each([
      ["a numeric string", `"5"`],
      ["null", "null"],
      ["a boolean", "true"],
      ["an array", "[5]"],
      ["an object", `{ "value": 5 }`],
    ])("fails closed to 0 on a flat project value that is %s", (_label, value) => {
      // A4: was "drops it and falls back to 3"; a non-number is an invalid policy value now.
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": ${value} } }`);

      expect(loadSettings(projectDir).handoff.maxHops).toBe(0);
    });

    it("fails closed to 0 when the flat project maxHops is invalid, even under a global cap of 9", () => {
      writeGlobalConfig(`{ "handoff": { "maxHops": 9 } }`);
      const projectDir = makeProjectDir(`{ "handoff": { "maxHops": -4 } }`);

      // A4: the invalid project policy used to be ignored (cap stayed 9); it
      // tightens to 0 now and never loosens.
      expect(loadSettings(projectDir).handoff.maxHops).toBe(0);
      expect(warnings.some((entry) => entry.includes("not a non-negative integer"))).toBe(true);
    });

    // QA security re-check Major 1: with a TIGHT global cap (0 = handoff
    // disabled, or 1), a hostile project file must not be able to raise it
    // to the looser default 3 by tripping the schema with an invalid value.
    describe("a tight global cap is never raised by an invalid project maxHops", () => {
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

      // A4: the invalid flat project policy fails closed to 0, so a global
      // cap of 1 becomes 0 (tighter), never looser; a cap of 0 stays 0.
      for (const globalCap of [0, 1]) {
        it.each(invalidValues)(`global ${globalCap}, project %s (.opencode file) -> 0, never above ${globalCap}`, (_label, value) => {
          writeGlobalConfig(`{ "handoff": { "maxHops": ${globalCap} } }`);
          const projectDir = makeProjectDir(`{ "handoff": { "maxHops": ${value} } }`);

          const settings = loadSettings(projectDir);

          expect(settings.handoff.maxHops).toBe(0);
          expect(settings.handoff.maxHops).toBeLessThanOrEqual(globalCap);
          expect(warnings.some((entry) => entry.includes("Invalid session-manager settings after merge"))).toBe(false);
        });

        it.each(invalidValues)(`global ${globalCap}, project %s (direct file) -> 0, never above ${globalCap}`, (_label, value) => {
          writeGlobalConfig(`{ "handoff": { "maxHops": ${globalCap} } }`);
          const projectDir = makeProjectDir();
          writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "handoff": { "maxHops": ${value} } }`));

          expect(loadSettings(projectDir).handoff.maxHops).toBe(0);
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
      // A4: new text (was "Ignoring handoff.maxHops in a global ...: not a non-negative integer").
      expect(
        warnings.some((entry) =>
          entry.includes("Invalid handoff.maxHops in a global opencode config: not a non-negative integer; ignoring it")
        )
      ).toBe(true);
    });

    it("an invalid maxHops never resets other keys: global grants stay, flat project grants stay ignored", () => {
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

    it("an invalid flat project maxHops in a project-only setup still leaves crossProject disabled", () => {
      // The former whole-object reset also disabled crossProject; the
      // per-key handling keeps that outcome (a flat project key can never grant).
      const projectDir = makeProjectDir(`{
        "crossProject": { "enabled": true, "tools": { "session_handoff": true } },
        "handoff": { "maxHops": -1 }
      }`);

      const settings = loadSettings(projectDir);

      // A4: 0, not 3 (invalid policy value fails closed).
      expect(settings.handoff.maxHops).toBe(0);
      expect(settings.crossProject.enabled).toBe(false);
      expect(isCrossProjectAllowed("session_handoff", settings)).toBe(false);
    });

    it("warns about an unknown key inside handoff and ignores it", () => {
      const projectDir = makeProjectDir(`{
        "handoff": { "maxHops": 2, "maxDepth": 99, "enabled": false }
      }`);

      const settings = loadSettings(projectDir);

      // 2: a flat project value may only tighten the default cap of 3.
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

    it("a flat project handoff value that is not an object fails closed (policy layer)", () => {
      // A4: was "ignored, maxHops stays 3". A non-object parent of a policy
      // value reads as the strictest value of every mirrored handoff key.
      const projectDir = makeProjectDir(`{ "handoff": 5 }`);

      const settings = loadSettings(projectDir);

      expect(settings.handoff.maxHops).toBe(0);
      expect(settings.handoff.askTimeoutMs).toBe(1);
      expect(settings.handoff.send).toEqual({ sameProject: "deny", otherProjects: "deny" });
      expect(settings.handoff.receive.sameProject).toBe("deny");
      expect(warnings.some((entry) => entry.includes("Invalid handoff in a project opencode config: not a JSON object"))).toBe(true);
    });
  });

  describe("config file sources (ADR 0009)", () => {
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

    it("does not let the direct project file grant cross-project access through flat keys either", () => {
      const projectDir = makeProjectDir();
      writeRaw(projectDir, "opencode.jsonc", pluginConfig(GRANT));

      const settings = loadSettings(projectDir);

      expect(settings.crossProject).toEqual(DEFAULT_SETTINGS.crossProject);
      // A4: new warning text (flat project key = tighten-only policy).
      const warning = warnings.find((entry) => entry.includes("Ignoring crossProject.enabled in a project opencode config"));
      expect(warning).toBeDefined();
      expect(warnings.some((entry) => entry.includes("Ignoring crossProject.tools.session_list in a project opencode config"))).toBe(true);
    });

    it("lets the direct project file grant through the permissions section (self-grant)", () => {
      const projectDir = makeProjectDir();
      writeRaw(
        projectDir,
        "opencode.jsonc",
        pluginConfig(`{ "permissions": { "crossProject": { "enabled": true, "tools": { "session_list": true } } } }`)
      );

      expect(isCrossProjectAllowed("session_list", loadSettings(projectDir))).toBe(true);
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
   * Epic A / A4 — the `permissions` / `policies` model and the admin tier
   * (PLAN_project_receive_grants.md, assumptions 4-12 and 16). Written
   * independently from the plan; the older Epic K tests below keep the
   * checks that still hold and carry a comment where an assertion changed.
   *
   * Rules under test (settings.ts):
   * - `permissions`: later tier wins (default < admin < global < project
   *   root < project .opencode), a project MAY loosen; lists are unioned.
   * - `policies`: unset = not applied; set values combine stricter-wins over
   *   every tier; effective = stricter(permissions, policies). Never loosened.
   * - flat keys: global/admin flat = permissions, project flat = policies
   *   (tighten-only, ignoredGrants + warnings), one deprecation warning each.
   */
  describe("handoff policy model (permissions / policies / admin tier, Epic A)", () => {
    const globalFile = () => join(globalConfigDir(), "opencode.jsonc");
    const directFile = (dir: string) => join(dir, "opencode.jsonc");
    const dotOpencodeFile = (dir: string) => join(dir, ".opencode", "opencode.jsonc");

    const warned = (needle: string) => warnings.some((entry) => entry.includes(needle));
    const warningEntry = (needle: string): LogEntry => {
      const found = warnings.find((entry) => entry.includes(needle));
      expect(found, `warning containing "${needle}"`).toBeDefined();
      return JSON.parse(found as string) as LogEntry;
    };
    const deprecations = () => warnings.filter((entry) => entry.includes("Deprecated flat session-manager keys"));

    describe("defaults", () => {
      it("has the documented defaults and an empty provenance", () => {
        const settings = loadSettings(makeProjectDir());

        expect(settings.handoff).toEqual({
          maxHops: 3,
          send: { sameProject: "allow", otherProjects: "deny" },
          receive: { sameProject: "allow", otherProjects: "deny", allowList: [], blockList: [] },
          askTimeoutMs: 300000,
          nonGitTargets: "deny",
        });
        // A4: the provenance shape changed from `receivePinned` to the two
        // sides of the receive cells (permissions / policies, assumption 11).
        expect(getHandoffProvenance(settings)).toEqual({
          receive: {
            permissions: { sameProject: "allow", otherProjects: "deny" },
            policies: { sameProject: null, otherProjects: null },
          },
          ignoredGrants: [],
        });
        expect(warnings).toHaveLength(0);
      });

      it("reports an empty provenance for settings not produced by loadSettings", () => {
        // A4: new provenance shape (see above); the permissions side is the
        // settings' own receive cells, no policies, no ignored grants.
        expect(getHandoffProvenance({ ...DEFAULT_SETTINGS })).toEqual({
          receive: {
            permissions: { sameProject: "allow", otherProjects: "deny" },
            policies: { sameProject: null, otherProjects: null },
          },
          ignoredGrants: [],
        });
      });

      it("default send is sameProject allow / otherProjects deny (BREAKING: otherProjects was ask)", () => {
        // A4: assumption 8, the old default `ask` is gone.
        expect(loadSettings(makeProjectDir()).handoff.send).toEqual({ sameProject: "allow", otherProjects: "deny" });
        expect(loadGlobalHandoffSettings().send).toEqual({ sameProject: "allow", otherProjects: "deny" });
      });

      it("default receive: an unknown sender project is denied, no trusted and no blocked senders", () => {
        const { receive } = loadSettings(makeProjectDir()).handoff;

        expect(receive).toEqual({ sameProject: "allow", otherProjects: "deny", allowList: [], blockList: [] });
      });
    });

    describe("permissions: code default < admin < global < project root < project .opencode", () => {
      it("each tier overrides the one before it (maxHops)", () => {
        const projectDir = makeProjectDir();
        const reload = () => {
          resetSettingsCache();
          return loadSettings(projectDir).handoff.maxHops;
        };
        expect(reload()).toBe(3);

        writeAdminConfig(`{ "permissions": { "handoff": { "maxHops": 5 } } }`);
        expect(reload()).toBe(5);

        writeGlobalConfig(`{ "permissions": { "handoff": { "maxHops": 7 } } }`);
        expect(reload()).toBe(7);

        writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "permissions": { "handoff": { "maxHops": 2 } } }`));
        expect(reload()).toBe(2);

        writeProjectConfig(projectDir, `{ "permissions": { "handoff": { "maxHops": 9 } } }`);
        expect(reload()).toBe(9);
        expect(warnings).toHaveLength(0);
      });

      it("a project permissions section beats global AND admin permissions, grants included", () => {
        writeAdminConfig(`{ "permissions": {
          "handoff": { "send": { "otherProjects": "deny" }, "receive": { "otherProjects": "deny" } },
          "crossProject": { "enabled": false }
        } }`);
        writeGlobalConfig(`{ "permissions": { "handoff": { "send": { "otherProjects": "ask" } } } }`);
        const projectDir = makeProjectDir(`{ "permissions": {
          "handoff": { "send": { "otherProjects": "allow" }, "receive": { "otherProjects": "ask" } },
          "crossProject": { "enabled": true, "tools": { "session_handoff": true } }
        } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.send.otherProjects).toBe("allow");
        expect(settings.handoff.receive.otherProjects).toBe("ask");
        expect(isCrossProjectAllowed("session_handoff", settings)).toBe(true);
        expect(getHandoffProvenance(settings).ignoredGrants).toEqual([]);
        expect(warnings).toHaveLength(0);
      });

      it("a global permissions section beats admin permissions (admin permissions are the lowest-precedence defaults)", () => {
        writeAdminConfig(`{ "permissions": { "handoff": { "send": { "otherProjects": "allow" }, "maxHops": 6 } } }`);
        writeGlobalConfig(`{ "permissions": { "handoff": { "send": { "otherProjects": "ask" } } } }`);

        const settings = loadSettings(makeProjectDir());

        expect(settings.handoff.send.otherProjects).toBe("ask");
        // Untouched by global: the admin value stays.
        expect(settings.handoff.maxHops).toBe(6);
      });

      it("a project permissions value can tighten too", () => {
        writeGlobalConfig(`{ "permissions": { "handoff": { "send": { "otherProjects": "allow" } } } }`);

        const settings = loadSettings(makeProjectDir(`{ "permissions": { "handoff": { "send": { "otherProjects": "deny" } } } }`));

        expect(settings.handoff.send.otherProjects).toBe("deny");
      });

      it("the permissions section of a file overrides the flat key of the same file", () => {
        writeGlobalConfig(`{ "handoff": { "maxHops": 5 }, "permissions": { "handoff": { "maxHops": 2 } } }`);

        expect(loadSettings(makeProjectDir()).handoff.maxHops).toBe(2);
        expect(deprecations()).toHaveLength(1);
      });

      it("export.directory is a permissions-only key: the project permissions section overrides a global flat one", () => {
        writeGlobalConfig(`{ "export": { "directory": "global-exports" } }`);
        const projectDir = makeProjectDir(`{ "permissions": { "export": { "directory": "project-exports" } } }`);

        expect(loadSettings(projectDir).export.directory).toBe("project-exports");
        expect(warnings).toHaveLength(0);
      });
    });

    describe("global grants (permissions)", () => {
      it("applies every global cell, the allowList (deduplicated) and the timeout from the permissions section", () => {
        writeGlobalConfig(`{ "permissions": {
          "handoff": {
            "send": { "sameProject": "ask", "otherProjects": "allow" },
            "receive": { "sameProject": "ask", "otherProjects": "ask", "allowList": ["prj_a", "prj_b", "prj_a"] },
            "askTimeoutMs": 900000
          }
        } }`);

        expect(loadSettings(makeProjectDir()).handoff).toEqual({
          maxHops: 3,
          send: { sameProject: "ask", otherProjects: "allow" },
          receive: { sameProject: "ask", otherProjects: "ask", allowList: ["prj_a", "prj_b"], blockList: [] },
          askTimeoutMs: 900000,
          nonGitTargets: "deny",
        });
        expect(warnings).toHaveLength(0);
      });

      it("applies the same values from the deprecated flat keys, with exactly one deprecation warning", () => {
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
          receive: { sameProject: "ask", otherProjects: "ask", allowList: ["prj_a", "prj_b"], blockList: [] },
          askTimeoutMs: 900000,
          nonGitTargets: "deny",
        });
        // A4: a flat key now always adds one deprecation warning (assumption 10).
        expect(warnings).toHaveLength(1);
        expect(deprecations()).toHaveLength(1);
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

    describe("policies: an unset policy is not applied, set values combine stricter-wins", () => {
      it("an unset policy is not applied: permissions looser than the code default stay", () => {
        writeGlobalConfig(`{ "permissions": {
          "handoff": { "send": { "otherProjects": "allow" }, "maxHops": 10 },
          "crossProject": { "enabled": true }
        } }`);

        const settings = loadSettings(makeProjectDir());

        expect(settings.handoff.send.otherProjects).toBe("allow");
        expect(settings.handoff.maxHops).toBe(10);
        expect(settings.crossProject.enabled).toBe(true);
        expect(getHandoffProvenance(settings).receive.policies).toEqual({ sameProject: null, otherProjects: null });
      });

      it("an empty policies section and a policy on another key change nothing", () => {
        writeGlobalConfig(`{
          "permissions": { "handoff": { "send": { "otherProjects": "allow" } } },
          "policies": {}
        }`);
        const projectDir = makeProjectDir(`{ "policies": { "handoff": { "maxHops": 1 } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.send.otherProjects).toBe("allow");
        expect(settings.handoff.maxHops).toBe(1);
        expect(getHandoffProvenance(settings).receive.policies).toEqual({ sameProject: null, otherProjects: null });
        expect(warnings).toHaveLength(0);
      });

      it("a policy floor tightens a looser permission (effect, count, positive and flag keys)", () => {
        writeGlobalConfig(`{
          "permissions": {
            "handoff": {
              "send": { "otherProjects": "allow" },
              "receive": { "sameProject": "allow", "otherProjects": "allow" },
              "maxHops": 10,
              "askTimeoutMs": 900000
            },
            "crossProject": { "enabled": true, "tools": { "session_list": true } }
          },
          "policies": {
            "handoff": {
              "send": { "otherProjects": "ask" },
              "receive": { "otherProjects": "ask" },
              "maxHops": 1,
              "askTimeoutMs": 1000
            },
            "crossProject": { "tools": { "session_list": false } }
          }
        }`);

        const settings = loadSettings(makeProjectDir());

        expect(settings.handoff.send.otherProjects).toBe("ask");
        expect(settings.handoff.receive.otherProjects).toBe("ask");
        // No policy on this cell: the permission stays.
        expect(settings.handoff.receive.sameProject).toBe("allow");
        expect(settings.handoff.maxHops).toBe(1);
        expect(settings.handoff.askTimeoutMs).toBe(1000);
        expect(settings.crossProject.enabled).toBe(true);
        expect(settings.crossProject.tools.session_list).toBe(false);
        expect(getHandoffProvenance(settings).receive).toEqual({
          permissions: { sameProject: "allow", otherProjects: "allow" },
          policies: { sameProject: null, otherProjects: "ask" },
        });
        expect(warnings).toHaveLength(0);
      });

      it("a policy looser than the permission changes nothing (stricter wins)", () => {
        writeGlobalConfig(`{
          "permissions": { "handoff": { "send": { "sameProject": "ask" }, "maxHops": 2 } },
          "policies": { "handoff": { "send": { "sameProject": "allow" }, "maxHops": 10 } }
        }`);

        const settings = loadSettings(makeProjectDir());

        expect(settings.handoff.send.sameProject).toBe("ask");
        expect(settings.handoff.maxHops).toBe(2);
      });

      it("policies of every tier combine stricter-wins (admin, global, project; either order)", () => {
        writeAdminConfig(`{ "policies": { "handoff": { "maxHops": 2, "receive": { "sameProject": "ask" } } } }`);
        writeGlobalConfig(`{ "policies": { "handoff": { "maxHops": 1 } } }`);
        const projectDir = makeProjectDir(`{ "policies": { "handoff": { "maxHops": 3, "receive": { "sameProject": "deny" } } } }`);
        // Direct file after-the-fact looser: ask, still stricter-wins.
        writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "policies": { "handoff": { "receive": { "sameProject": "ask" } } } }`));

        const settings = loadSettings(projectDir);

        expect(settings.handoff.maxHops).toBe(1);
        expect(settings.handoff.receive.sameProject).toBe("deny");
        expect(getHandoffProvenance(settings).receive.policies.sameProject).toBe("deny");
      });

      it("keeps the stricter policy across both project files (ask then deny, and deny then ask)", () => {
        // A4: replaces the old "strictest pin" test; the cell is sameProject
        // (default allow) so the result is not just the default deny.
        const askThenDeny = makeProjectDir(`{ "policies": { "handoff": { "receive": { "sameProject": "deny" } } } }`);
        writeRaw(askThenDeny, "opencode.jsonc", pluginConfig(`{ "policies": { "handoff": { "receive": { "sameProject": "ask" } } } }`));
        const askThenDenySettings = loadSettings(askThenDeny);
        expect(askThenDenySettings.handoff.receive.sameProject).toBe("deny");
        expect(getHandoffProvenance(askThenDenySettings).receive.policies.sameProject).toBe("deny");

        const denyThenAsk = makeProjectDir(`{ "policies": { "handoff": { "receive": { "sameProject": "ask" } } } }`);
        writeRaw(denyThenAsk, "opencode.jsonc", pluginConfig(`{ "policies": { "handoff": { "receive": { "sameProject": "deny" } } } }`));
        const denyThenAskSettings = loadSettings(denyThenAsk);
        expect(denyThenAskSettings.handoff.receive.sameProject).toBe("deny");
        expect(getHandoffProvenance(denyThenAskSettings).receive.policies.sameProject).toBe("deny");
      });

      it("a global policy is never loosened by a project permissions value (policy always wins)", () => {
        writeGlobalConfig(`{ "policies": { "handoff": { "send": { "otherProjects": "deny" }, "receive": { "otherProjects": "deny" } } } }`);
        const projectDir = makeProjectDir(`{ "permissions": {
          "handoff": { "send": { "otherProjects": "allow" }, "receive": { "otherProjects": "allow", "allowList": ["prj_x"] } }
        } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.send.otherProjects).toBe("deny");
        expect(settings.handoff.receive.otherProjects).toBe("deny");
        // The allowList hit is kept as data; the resolver only lifts the permissions side (assumption 16).
        expect(settings.handoff.receive.allowList).toEqual(["prj_x"]);
        expect(getHandoffProvenance(settings).receive).toEqual({
          permissions: { sameProject: "allow", otherProjects: "allow" },
          policies: { sameProject: null, otherProjects: "deny" },
        });
      });
    });

    describe("project policy is tighten-only", () => {
      it("tightens a global permission (policies deny / lower number / false)", () => {
        writeGlobalConfig(`{ "permissions": {
          "handoff": { "send": { "otherProjects": "allow" }, "maxHops": 10, "askTimeoutMs": 900000 },
          "crossProject": { "enabled": true }
        } }`);
        const projectDir = makeProjectDir(`{ "policies": {
          "handoff": { "send": { "otherProjects": "deny" }, "maxHops": 4, "askTimeoutMs": 5000 },
          "crossProject": { "enabled": false }
        } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.send.otherProjects).toBe("deny");
        expect(settings.handoff.maxHops).toBe(4);
        expect(settings.handoff.askTimeoutMs).toBe(5000);
        expect(settings.crossProject.enabled).toBe(false);
        expect(warnings).toHaveLength(0);
      });

      it("cannot loosen: a looser policies value changes nothing, with no ignored grant and no warning", () => {
        writeGlobalConfig(`{ "permissions": {
          "handoff": { "send": { "otherProjects": "ask" }, "maxHops": 4 },
          "crossProject": { "enabled": false }
        } }`);
        const projectDir = makeProjectDir(`{ "policies": {
          "handoff": { "send": { "otherProjects": "allow" }, "maxHops": 10 },
          "crossProject": { "enabled": true }
        } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.send.otherProjects).toBe("ask");
        expect(settings.handoff.maxHops).toBe(4);
        expect(settings.crossProject.enabled).toBe(false);
        // Only a flat project key records an ignored grant; a policies value that is looser is a no-op.
        expect(getHandoffProvenance(settings).ignoredGrants).toEqual([]);
        expect(warnings).toHaveLength(0);
      });

      it.each([
        ["send.sameProject", (s: SessionManagerSettings) => s.handoff.send.sameProject],
        ["send.otherProjects", (s: SessionManagerSettings) => s.handoff.send.otherProjects],
        ["receive.sameProject", (s: SessionManagerSettings) => s.handoff.receive.sameProject],
        ["receive.otherProjects", (s: SessionManagerSettings) => s.handoff.receive.otherProjects],
      ])("a project policies 'allow' on %s never loosens a global deny", (cell, read) => {
        writeGlobalConfig(`{ "permissions": { "handoff": {
          "send": { "sameProject": "deny", "otherProjects": "deny" },
          "receive": { "sameProject": "deny", "otherProjects": "deny" }
        } } }`);
        const [section, name] = cell.split(".");
        const projectDir = makeProjectDir(`{ "policies": { "handoff": { "${section}": { "${name}": "allow" } } } }`);

        expect(read(loadSettings(projectDir))).toBe("deny");
      });
    });

    describe("flat-key compatibility (assumption 10)", () => {
      it("a GLOBAL flat key is read as permissions, with one deprecation warning naming the file", () => {
        writeGlobalConfig(`{
          "crossProject": { "enabled": true, "tools": { "session_list": true } },
          "handoff": { "maxHops": 5, "send": { "otherProjects": "allow" } },
          "logLevel": "warn"
        }`);

        const settings = loadSettings(makeProjectDir());

        expect(settings.crossProject.enabled).toBe(true);
        expect(settings.crossProject.tools.session_list).toBe(true);
        expect(settings.handoff.maxHops).toBe(5);
        expect(settings.handoff.send.otherProjects).toBe("allow");
        expect(deprecations()).toHaveLength(1);
        const extra = warningEntry("Deprecated flat session-manager keys in a global opencode config").extra ?? {};
        expect(extra).toMatchObject({ path: globalFile(), mapsTo: "permissions" });
        for (const key of ["crossProject", "handoff", "logLevel"]) {
          expect(String(extra.keys)).toContain(key);
        }
        // A permission, not a policy: a project permissions value may override it.
        const overridden = loadSettings(makeProjectDir(`{ "permissions": { "handoff": { "maxHops": 8 } } }`));
        expect(overridden.handoff.maxHops).toBe(8);
      });

      it("a PROJECT flat key is read as a policy (mapsTo policies)", () => {
        const projectDir = makeProjectDir(`{ "handoff": { "maxHops": 2 } }`);

        expect(loadSettings(projectDir).handoff.maxHops).toBe(2);
        expect(warningEntry("Deprecated flat session-manager keys in a project opencode config").extra).toMatchObject({
          path: dotOpencodeFile(projectDir),
          keys: "handoff",
          mapsTo: "policies",
        });
      });

      it("flat nonGitTargets, export and logFile are NOT deprecated and warn nothing", () => {
        writeGlobalConfig(`{ "handoff": { "nonGitTargets": "ask" }, "export": { "directory": "g" }, "logFile": true }`);
        const projectDir = makeProjectDir(`{ "handoff": { "nonGitTargets": "deny" }, "export": { "directory": "p" } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.nonGitTargets).toBe("deny");
        expect(settings.export.directory).toBe("p");
        expect(warnings).toHaveLength(0);
      });

      it("a flat project value looser than the effective value is ignored, recorded and warned", () => {
        const projectDir = makeProjectDir(`{ "handoff": { "send": { "otherProjects": "allow" } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.send.otherProjects).toBe("deny");
        expect(getHandoffProvenance(settings).ignoredGrants).toEqual([
          {
            key: "handoff.send.otherProjects",
            path: dotOpencodeFile(projectDir),
            value: "allow",
            effective: "deny",
            effectiveFrom: "default",
          },
        ]);
        const extra = warningEntry("Ignoring handoff.send.otherProjects in a project opencode config").extra ?? {};
        expect(extra).toMatchObject({
          key: "handoff.send.otherProjects",
          path: dotOpencodeFile(projectDir),
          value: "allow",
          effective: "deny",
          effectiveFrom: "default",
        });
        expect(warningEntry("Ignoring handoff.send.otherProjects").message).toContain("may only tighten");
      });

      it("names the project file and the file that set the effective value in the warning", () => {
        // A4: the code default send is deny now, so the global file sets `ask`
        // to make the effective value come from it; the extra `global` field
        // is gone (effectiveFrom carries the file).
        writeGlobalConfig(`{ "permissions": { "handoff": { "send": { "otherProjects": "ask" } } } }`);
        const projectDir = makeProjectDir(`{ "handoff": { "send": { "otherProjects": "allow" } } }`);

        loadSettings(projectDir);

        expect(warningEntry("Ignoring handoff.send.otherProjects").extra).toMatchObject({
          path: dotOpencodeFile(projectDir),
          effective: "ask",
          effectiveFrom: globalFile(),
        });
      });

      it.each([
        ["send.sameProject", (s: SessionManagerSettings) => s.handoff.send.sameProject],
        ["send.otherProjects", (s: SessionManagerSettings) => s.handoff.send.otherProjects],
        ["receive.sameProject", (s: SessionManagerSettings) => s.handoff.receive.sameProject],
        ["receive.otherProjects", (s: SessionManagerSettings) => s.handoff.receive.otherProjects],
      ])("a flat project 'allow' on %s never loosens a global deny", (cell, read) => {
        writeGlobalConfig(`{ "permissions": { "handoff": {
          "send": { "sameProject": "deny", "otherProjects": "deny" },
          "receive": { "sameProject": "deny", "otherProjects": "deny" }
        } } }`);
        const [section, name] = cell.split(".");
        const projectDir = makeProjectDir(`{ "handoff": { "${section}": { "${name}": "allow" } } }`);

        const settings = loadSettings(projectDir);

        expect(read(settings)).toBe("deny");
        expect(getHandoffProvenance(settings).ignoredGrants.map((grant) => grant.key)).toEqual([`handoff.${cell}`]);
      });

      it("applies a flat project value that is as strict or stricter", () => {
        const projectDir = makeProjectDir(`{ "handoff": {
          "send": { "sameProject": "ask", "otherProjects": "deny" },
          "receive": { "sameProject": "deny" }
        } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.send).toEqual({ sameProject: "ask", otherProjects: "deny" });
        expect(settings.handoff.receive.sameProject).toBe("deny");
        expect(getHandoffProvenance(settings).ignoredGrants).toEqual([]);
        // A4: only the deprecation warning, no ignored-grant warning.
        expect(warnings).toHaveLength(1);
        expect(deprecations()).toHaveLength(1);
      });

      it("tightens a global grant (global allow, flat project ask)", () => {
        writeGlobalConfig(`{ "permissions": { "handoff": { "send": { "otherProjects": "allow" } } } }`);
        const projectDir = makeProjectDir(`{ "handoff": { "send": { "otherProjects": "ask" } } }`);

        expect(loadSettings(projectDir).handoff.send.otherProjects).toBe("ask");
        // Deprecation only.
        expect(warnings).toHaveLength(1);
      });

      it("a flat project allowList is ignored, recorded and warned (a flat project key can never grant)", () => {
        writeGlobalConfig(`{ "permissions": { "handoff": { "receive": { "allowList": ["prj_trusted"] } } } }`);
        const projectDir = makeProjectDir(`{ "handoff": { "receive": { "allowList": ["prj_evil"] } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.receive.allowList).toEqual(["prj_trusted"]);
        expect(getHandoffProvenance(settings).ignoredGrants).toMatchObject([
          { key: "handoff.receive.allowList", path: dotOpencodeFile(projectDir), value: '["prj_evil"]' },
        ]);
        expect(warned("Ignoring the flat handoff.receive.allowList in a project opencode config")).toBe(true);
      });

      it("a flat project allowList is ignored when no other tier has a list", () => {
        const projectDir = makeProjectDir(`{ "handoff": { "receive": { "allowList": ["prj_evil"] } } }`);

        expect(loadSettings(projectDir).handoff.receive.allowList).toEqual([]);
      });

      it("a flat project receive 'ask' under the default deny is a looser value: ignored grant, cell stays deny", () => {
        // A4: was a "pin" (cell stays deny, NO ignored grant). Now a flat
        // project key is a policy: 'ask' is looser than the effective deny, so
        // it is recorded as ignored; it still sits on the policies side
        // (stricter(deny, ask) = deny, harmless).
        const projectDir = makeProjectDir(`{ "handoff": { "receive": { "otherProjects": "ask" } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.receive.otherProjects).toBe("deny");
        expect(getHandoffProvenance(settings).receive.policies).toEqual({ sameProject: null, otherProjects: "ask" });
        expect(getHandoffProvenance(settings).ignoredGrants.map((grant) => grant.key)).toEqual(["handoff.receive.otherProjects"]);
      });

      it("a global flat value never creates a policy", () => {
        writeGlobalConfig(`{ "handoff": { "receive": { "otherProjects": "deny", "sameProject": "ask" } } }`);

        expect(getHandoffProvenance(loadSettings(makeProjectDir())).receive.policies).toEqual({
          sameProject: null,
          otherProjects: null,
        });
      });

      it("a global policies section creates the policy side of a receive cell", () => {
        writeGlobalConfig(`{ "policies": { "handoff": { "receive": { "otherProjects": "deny", "sameProject": "ask" } } } }`);

        const settings = loadSettings(makeProjectDir());

        expect(getHandoffProvenance(settings).receive.policies).toEqual({ sameProject: "ask", otherProjects: "deny" });
        expect(settings.handoff.receive.sameProject).toBe("ask");
      });

      it("ignores an invalid flat project cell with a warning: it fails closed to deny (it is a policy)", () => {
        // A4: used to leave the cell untouched; an invalid policy value fails
        // closed to the strictest value of its class.
        const projectDir = makeProjectDir(`{ "handoff": { "send": { "otherProjects": "maybe", "sameProject": 5 } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.send).toEqual({ sameProject: "deny", otherProjects: "deny" });
        expect(getHandoffProvenance(settings).ignoredGrants).toEqual([]);
        expect(
          warned("Invalid handoff.send.otherProjects in a project opencode config: not one of allow, ask, deny; failing closed to deny")
        ).toBe(true);
        expect(warned("Invalid handoff.send.sameProject in a project opencode config: not one of allow, ask, deny")).toBe(true);
      });

      it("a non-object flat project handoff.send / handoff.receive fails closed to deny", () => {
        // A4: used to be ignored.
        const projectDir = makeProjectDir(`{ "handoff": { "send": "deny", "receive": [] } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.send).toEqual({ sameProject: "deny", otherProjects: "deny" });
        expect(settings.handoff.receive).toEqual({ sameProject: "deny", otherProjects: "deny", allowList: [], blockList: [] });
        expect(warned("Invalid handoff.send in a project opencode config: not a JSON object; failing closed to deny")).toBe(true);
      });
    });

    describe("handoff.askTimeoutMs", () => {
      it("defaults to 300000", () => {
        expect(loadSettings(makeProjectDir()).handoff.askTimeoutMs).toBe(300000);
      });

      it("ignores a flat project raise (recorded, warned) and applies a flat project lowering", () => {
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
        // A4: new warning text (flat project key = policy, tighten-only).
        expect(warned("Ignoring handoff.askTimeoutMs in a project opencode config: a flat project key is read as a policy")).toBe(true);

        const lowered = makeProjectDir(`{ "handoff": { "askTimeoutMs": 1000 } }`);
        expect(loadSettings(lowered).handoff.askTimeoutMs).toBe(1000);
      });

      it("a project permissions raise is applied; a project policies raise is not", () => {
        // A4: used to be tighten-only for every project key.
        expect(loadSettings(makeProjectDir(`{ "permissions": { "handoff": { "askTimeoutMs": 600000 } } }`)).handoff.askTimeoutMs).toBe(600000);
        const policyRaise = loadSettings(makeProjectDir(`{ "policies": { "handoff": { "askTimeoutMs": 600000 } } }`));
        expect(policyRaise.handoff.askTimeoutMs).toBe(300000);
        expect(getHandoffProvenance(policyRaise).ignoredGrants).toEqual([]);
      });

      it("lets the global file raise it, and a flat project only lower it from there", () => {
        writeGlobalConfig(`{ "handoff": { "askTimeoutMs": 900000 } }`);

        expect(loadSettings(makeProjectDir()).handoff.askTimeoutMs).toBe(900000);
        expect(loadSettings(makeProjectDir(`{ "handoff": { "askTimeoutMs": 950000 } }`)).handoff.askTimeoutMs).toBe(900000);
        expect(loadSettings(makeProjectDir(`{ "handoff": { "askTimeoutMs": 5000 } }`)).handoff.askTimeoutMs).toBe(5000);
      });

      it("never lets a later flat project file raise a lowered value back", () => {
        const projectDir = makeProjectDir(`{ "handoff": { "askTimeoutMs": 200000 } }`);
        writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "handoff": { "askTimeoutMs": 100000 } }`));

        // The direct file lowers to 100000, then .opencode/ (200000) is a raise relative to it.
        expect(loadSettings(projectDir).handoff.askTimeoutMs).toBe(100000);
        expect(warned("Ignoring handoff.askTimeoutMs in a project opencode config")).toBe(true);
      });

      // A4: a flat project key is a policy and an invalid policy value fails
      // closed to the strictest value of its class: 1 ms (it used to be ignored,
      // keeping the previous 60000).
      it.each([
        ["zero", "0"],
        ["negative", "-5"],
        ["fractional", "1.5"],
        ["a string", `"soon"`],
      ])("an invalid flat project value (%s) fails closed to 1 ms, with a warning", (_label, value) => {
        writeGlobalConfig(`{ "permissions": { "handoff": { "askTimeoutMs": 60000 } } }`);
        const projectDir = makeProjectDir(`{ "handoff": { "askTimeoutMs": ${value} } }`);

        expect(loadSettings(projectDir).handoff.askTimeoutMs).toBe(1);
        expect(warned("not a positive integer; failing closed to 1")).toBe(true);
      });

      it("an invalid project permissions value is ignored and keeps the previous value", () => {
        writeGlobalConfig(`{ "permissions": { "handoff": { "askTimeoutMs": 60000 } } }`);
        const projectDir = makeProjectDir(`{ "permissions": { "handoff": { "askTimeoutMs": 0 } } }`);

        expect(loadSettings(projectDir).handoff.askTimeoutMs).toBe(60000);
        expect(warned("Invalid permissions.handoff.askTimeoutMs in a project opencode config: not a positive integer; ignoring it")).toBe(true);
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
        // A4: the warning says "a global" (was "the global").
        expect(warningEntry(`Invalid handoff.${cell} in a global opencode config`).message).toContain("failing closed to deny");
      });

      it("an invalid global permissions-section cell fails closed too, and the section name is in the warning", () => {
        writeGlobalConfig(`{ "permissions": { "handoff": { "send": { "otherProjects": "alow" } } } }`);

        expect(loadSettings(makeProjectDir()).handoff.send.otherProjects).toBe("deny");
        expect(warned("Invalid permissions.handoff.send.otherProjects in a global opencode config")).toBe(true);
      });

      it("a typo in one global cell leaves the other cells at their defaults", () => {
        // A4: the typo is on send.sameProject (default allow); with the new
        // default send.otherProjects deny the old otherProjects typo no longer
        // told "fail closed" from "default".
        writeGlobalConfig(`{ "handoff": { "send": { "sameProject": "permit" } } }`);

        const settings = loadSettings(makeProjectDir());

        expect(settings.handoff.send).toEqual({ sameProject: "deny", otherProjects: "deny" });
        expect(settings.handoff.receive).toEqual({ sameProject: "allow", otherProjects: "deny", allowList: [], blockList: [] });
      });

      it("a flat project cannot loosen a failed-closed global cell", () => {
        // A4: the typo is on send.sameProject (default allow), see above.
        writeGlobalConfig(`{ "handoff": { "send": { "sameProject": "alow" } } }`);
        const projectDir = makeProjectDir(`{ "handoff": { "send": { "sameProject": "allow" } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.send.sameProject).toBe("deny");
        expect(getHandoffProvenance(settings).ignoredGrants.map((grant) => grant.key)).toEqual(["handoff.send.sameProject"]);
      });

      it("a project permissions value DOES replace a failed-closed global permissions cell (project beats global)", () => {
        // A4: new rule (assumption 5); only a policies value is never loosened.
        writeGlobalConfig(`{ "handoff": { "send": { "sameProject": "alow" } } }`);
        const projectDir = makeProjectDir(`{ "permissions": { "handoff": { "send": { "sameProject": "allow" } } } }`);

        expect(loadSettings(projectDir).handoff.send.sameProject).toBe("allow");
      });

      it("a non-object global handoff denies every send/receive cell", () => {
        writeGlobalConfig(`{ "handoff": 5 }`);

        const settings = loadSettings(makeProjectDir());

        expect(settings.handoff.send).toEqual({ sameProject: "deny", otherProjects: "deny" });
        expect(settings.handoff.receive).toEqual({ sameProject: "deny", otherProjects: "deny", allowList: [], blockList: [] });
        expect(settings.handoff.maxHops).toBe(3);
        expect(warned("Invalid handoff in a global opencode config: not a JSON object; failing closed to deny")).toBe(true);
      });

      it.each([
        ["a string", `"nope"`],
        ["null", "null"],
        ["an array", "[]"],
      ])("a global handoff.send that is %s denies the send cells only", (_label, value) => {
        writeGlobalConfig(`{ "handoff": { "send": ${value} } }`);

        const settings = loadSettings(makeProjectDir());

        expect(settings.handoff.send).toEqual({ sameProject: "deny", otherProjects: "deny" });
        expect(settings.handoff.receive).toEqual({ sameProject: "allow", otherProjects: "deny", allowList: [], blockList: [] });
        expect(warned("Invalid handoff.send in a global opencode config: not a JSON object; failing closed to deny")).toBe(true);
      });

      it("a global handoff.receive that is not an object denies the receive cells only", () => {
        writeGlobalConfig(`{ "handoff": { "receive": "allow" } }`);

        const settings = loadSettings(makeProjectDir());

        expect(settings.handoff.receive).toEqual({ sameProject: "deny", otherProjects: "deny", allowList: [], blockList: [] });
        expect(settings.handoff.send).toEqual({ sameProject: "allow", otherProjects: "deny" });
      });

      it("a flat project cannot loosen a failed-closed global handoff block", () => {
        writeGlobalConfig(`{ "handoff": 5 }`);
        const projectDir = makeProjectDir(`{ "handoff": { "send": { "sameProject": "allow" }, "receive": { "sameProject": "allow" } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.send.sameProject).toBe("deny");
        expect(settings.handoff.receive.sameProject).toBe("deny");
      });
    });

    describe("invalid policy values fail closed (flag / count / positive / level / effect, non-object parent)", () => {
      // Every case pairs the broken policy with a LOOSER project permissions
      // value: the policy must still win (assumption 16).
      it("effect: an invalid policy cell becomes deny even with a project permissions allow", () => {
        writeGlobalConfig(`{ "policies": { "handoff": { "send": { "otherProjects": "alow" } } } }`);
        const projectDir = makeProjectDir(`{ "permissions": { "handoff": { "send": { "otherProjects": "allow" } } } }`);

        expect(loadSettings(projectDir).handoff.send.otherProjects).toBe("deny");
        expect(
          warned("Invalid policies.handoff.send.otherProjects in a global opencode config: not one of allow, ask, deny; failing closed to deny")
        ).toBe(true);
      });

      it("effect (receive): a broken receive policy also overrides a project allowList hit side", () => {
        writeGlobalConfig(`{ "policies": { "handoff": { "receive": { "otherProjects": 7 } } } }`);
        const projectDir = makeProjectDir(`{ "permissions": { "handoff": { "receive": { "otherProjects": "allow", "allowList": ["prj_x"] } } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.receive.otherProjects).toBe("deny");
        expect(getHandoffProvenance(settings).receive.policies.otherProjects).toBe("deny");
      });

      it("count: an invalid maxHops policy becomes 0", () => {
        writeGlobalConfig(`{ "policies": { "handoff": { "maxHops": -1 } } }`);
        const projectDir = makeProjectDir(`{ "permissions": { "handoff": { "maxHops": 10 } } }`);

        expect(loadSettings(projectDir).handoff.maxHops).toBe(0);
        expect(warned("Invalid policies.handoff.maxHops in a global opencode config: not a non-negative integer; failing closed to 0")).toBe(true);
      });

      it("positive: an invalid askTimeoutMs policy becomes 1", () => {
        writeGlobalConfig(`{ "policies": { "handoff": { "askTimeoutMs": 0 } } }`);
        const projectDir = makeProjectDir(`{ "permissions": { "handoff": { "askTimeoutMs": 900000 } } }`);

        expect(loadSettings(projectDir).handoff.askTimeoutMs).toBe(1);
        expect(warned("Invalid policies.handoff.askTimeoutMs in a global opencode config: not a positive integer; failing closed to 1")).toBe(true);
      });

      it("flag: an invalid crossProject policy becomes false (enabled and per tool)", () => {
        writeGlobalConfig(`{ "policies": { "crossProject": { "enabled": "yes", "tools": { "session_list": 1 } } } }`);
        const projectDir = makeProjectDir(`{ "permissions": { "crossProject": { "enabled": true, "tools": { "session_list": true, "session_search": true } } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.crossProject.enabled).toBe(false);
        expect(settings.crossProject.tools.session_list).toBe(false);
        expect(isCrossProjectAllowed("session_search", settings)).toBe(false);
        expect(warned("Invalid policies.crossProject.enabled in a global opencode config: not a boolean; failing closed to false")).toBe(true);
      });

      it("flag: only the broken tool is closed, the enable switch stays a permission", () => {
        writeGlobalConfig(`{ "policies": { "crossProject": { "tools": { "session_list": "off" } } } }`);
        const projectDir = makeProjectDir(`{ "permissions": { "crossProject": { "enabled": true, "tools": { "session_list": true, "session_search": true } } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.crossProject.enabled).toBe(true);
        expect(settings.crossProject.tools.session_list).toBe(false);
        expect(settings.crossProject.tools.session_search).toBe(true);
      });

      it("level: an invalid logLevel policy becomes error", () => {
        writeGlobalConfig(`{ "policies": { "logLevel": "verbose" } }`);
        const projectDir = makeProjectDir(`{ "permissions": { "logLevel": "debug" } }`);

        expect(loadLoggerSettings(projectDir)).toEqual({ logLevel: "error" });
        loadSettings(projectDir);
        expect(warned("Invalid policies.logLevel in a global opencode config: not one of error, warn, info, debug; failing closed to error")).toBe(true);
      });

      it("non-object parent: policies.handoff that is not an object closes every mirrored handoff key", () => {
        writeGlobalConfig(`{
          "permissions": { "handoff": {
            "maxHops": 9, "askTimeoutMs": 900000,
            "send": { "sameProject": "allow", "otherProjects": "allow" },
            "receive": { "sameProject": "allow", "otherProjects": "allow" }
          } },
          "policies": { "handoff": 5 }
        }`);
        const projectDir = makeProjectDir(`{ "permissions": { "handoff": { "maxHops": 10, "send": { "otherProjects": "allow" } } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.maxHops).toBe(0);
        expect(settings.handoff.askTimeoutMs).toBe(1);
        expect(settings.handoff.send).toEqual({ sameProject: "deny", otherProjects: "deny" });
        expect(settings.handoff.receive.sameProject).toBe("deny");
        expect(settings.handoff.receive.otherProjects).toBe("deny");
        expect(warned("Invalid policies.handoff in a global opencode config: not a JSON object")).toBe(true);
      });

      it("non-object parent: policies.handoff.send that is not an object closes the send cells only", () => {
        writeGlobalConfig(`{
          "permissions": { "handoff": { "send": { "sameProject": "allow", "otherProjects": "allow" }, "receive": { "otherProjects": "allow" } } },
          "policies": { "handoff": { "send": "x" } }
        }`);
        const projectDir = makeProjectDir(`{ "permissions": { "handoff": { "send": { "otherProjects": "allow" } } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.send).toEqual({ sameProject: "deny", otherProjects: "deny" });
        expect(settings.handoff.receive.otherProjects).toBe("allow");
      });

      it("non-object parent: a policies section that is not an object closes every mirrored key", () => {
        writeGlobalConfig(`{
          "permissions": { "handoff": { "maxHops": 9 }, "crossProject": { "enabled": true } },
          "policies": "nope"
        }`);
        const projectDir = makeProjectDir(`{ "permissions": { "handoff": { "send": { "otherProjects": "allow" } } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.maxHops).toBe(0);
        expect(settings.handoff.send.otherProjects).toBe("deny");
        expect(settings.crossProject.enabled).toBe(false);
        expect(warned("Invalid policies in a global opencode config: not a JSON object; failing closed to the strictest value of every mirrored key")).toBe(true);
      });

      it("a PROJECT policies value that is invalid fails closed too (it only tightens)", () => {
        writeGlobalConfig(`{ "permissions": { "handoff": { "maxHops": 5 }, "crossProject": { "enabled": true } } }`);
        const projectDir = makeProjectDir(`{ "policies": { "handoff": { "maxHops": "x" }, "crossProject": { "enabled": null } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.maxHops).toBe(0);
        expect(settings.crossProject.enabled).toBe(false);
      });

      it("an invalid PERMISSIONS value of a non-project tier: effects fail closed to deny, other keys are ignored", () => {
        writeGlobalConfig(`{ "permissions": {
          "handoff": { "maxHops": "many", "send": { "otherProjects": 3 } },
          "crossProject": { "enabled": "yes" }
        } }`);

        const settings = loadSettings(makeProjectDir());

        expect(settings.handoff.send.otherProjects).toBe("deny");
        expect(settings.handoff.maxHops).toBe(3);
        expect(settings.crossProject.enabled).toBe(false);
        expect(warned("Invalid permissions.handoff.maxHops in a global opencode config: not a non-negative integer; ignoring it")).toBe(true);
      });
    });

    describe("lists: allowList (permissions) and blockList (policies) are unioned across tiers", () => {
      it("allowList unions admin, global (flat and permissions) and project permissions, deduplicated", () => {
        writeAdminConfig(`{ "permissions": { "handoff": { "receive": { "allowList": ["prj_a"] } } } }`);
        writeGlobalConfig(`{
          "handoff": { "receive": { "allowList": ["prj_b", "prj_a"] } },
          "permissions": { "handoff": { "receive": { "allowList": ["prj_d"] } } }
        }`);
        const projectDir = makeProjectDir(`{ "permissions": { "handoff": { "receive": { "allowList": ["prj_c", "prj_b"] } } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.receive.allowList).toEqual(["prj_a", "prj_b", "prj_d", "prj_c"]);
        expect(getHandoffProvenance(settings).ignoredGrants).toEqual([]);
      });

      it("a project permissions allowList adds senders on top of the global one and can never remove them", () => {
        writeGlobalConfig(`{ "permissions": { "handoff": { "receive": { "allowList": ["prj_trusted"] } } } }`);

        expect(loadSettings(makeProjectDir(`{ "permissions": { "handoff": { "receive": { "allowList": ["prj_new"] } } } }`)).handoff.receive.allowList).toEqual([
          "prj_trusted",
          "prj_new",
        ]);
        expect(loadSettings(makeProjectDir(`{ "permissions": { "handoff": { "receive": { "allowList": [] } } } }`)).handoff.receive.allowList).toEqual([
          "prj_trusted",
        ]);
      });

      it("blockList unions admin, global and both project files, deduplicated", () => {
        writeAdminConfig(`{ "policies": { "handoff": { "receive": { "blockList": ["prj_x"] } } } }`);
        writeGlobalConfig(`{ "policies": { "handoff": { "receive": { "blockList": ["prj_y", "prj_x"] } } } }`);
        const projectDir = makeProjectDir(`{ "policies": { "handoff": { "receive": { "blockList": ["prj_w"] } } } }`);
        writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "policies": { "handoff": { "receive": { "blockList": ["prj_z"] } } } }`));

        expect(loadSettings(projectDir).handoff.receive.blockList).toEqual(["prj_x", "prj_y", "prj_z", "prj_w"]);
      });

      it("an admin blockList entry cannot be removed by a lower tier (empty lists, allowList hit)", () => {
        writeAdminConfig(`{ "policies": { "handoff": { "receive": { "blockList": ["prj_bad"] } } } }`);
        writeGlobalConfig(`{ "policies": { "handoff": { "receive": { "blockList": [] } } } }`);
        const projectDir = makeProjectDir(`{
          "policies": { "handoff": { "receive": { "blockList": [] } } },
          "permissions": { "handoff": { "receive": { "allowList": ["prj_bad"] } } }
        }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.receive.blockList).toEqual(["prj_bad"]);
        // The allowList keeps the entry as data; decide() makes the blockList absolute.
        expect(settings.handoff.receive.allowList).toEqual(["prj_bad"]);
      });

      it("blockList lives in policies only: a flat, permissions or admin-flat blockList is an unknown key and ignored", () => {
        writeGlobalConfig(`{ "permissions": { "handoff": { "receive": { "blockList": ["prj_perm"] } } } }`);
        const projectDir = makeProjectDir(`{ "handoff": { "receive": { "blockList": ["prj_flat"] } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.receive.blockList).toEqual([]);
        expect(warned("Ignoring unknown permissions.handoff.receive config keys")).toBe(true);
        expect(warningEntry("Ignoring unknown handoff.receive config keys").extra).toMatchObject({ keys: "blockList" });
      });

      it("allowList lives in permissions only: a policies allowList is an unknown key and ignored", () => {
        writeGlobalConfig(`{ "policies": { "handoff": { "receive": { "allowList": ["prj_x"] } } } }`);

        const settings = loadSettings(makeProjectDir());

        expect(settings.handoff.receive.allowList).toEqual([]);
        expect(warned("Ignoring unknown policies.handoff.receive config keys")).toBe(true);
      });

      // A4: this case asserted `[]` before the epic-end security QA: dropping the
      // WHOLE array on one bad element un-blocked the valid sender `ok`. The
      // blockList is now filtered per element; valid entries always survive.
      it("keeps the valid entries of a global blockList with an invalid element (warned)", () => {
        writeGlobalConfig(`{ "policies": { "handoff": { "receive": { "blockList": ["ok", 5, ""] } } } }`);

        expect(loadSettings(makeProjectDir()).handoff.receive.blockList).toEqual(["ok"]);
        expect(warned("Ignoring invalid policies.handoff.receive.blockList entries in a global opencode config")).toBe(true);
      });

      it("keeps the valid entries of an admin blockList with an invalid element; no lower tier removes them", () => {
        writeAdminConfig(`{ "policies": { "handoff": { "receive": { "blockList": ["prj_admin", 7, null] } } } }`);
        writeGlobalConfig(`{ "policies": { "handoff": { "receive": { "blockList": "not-an-array" } } } }`);
        const projectDir = makeProjectDir(`{ "policies": { "handoff": { "receive": { "blockList": [false] } } } }`);

        expect(loadSettings(projectDir).handoff.receive.blockList).toEqual(["prj_admin"]);
        expect(warned("Ignoring invalid policies.handoff.receive.blockList entries in a admin opencode config")).toBe(true);
        expect(warned("Ignoring policies.handoff.receive.blockList in a global opencode config: not an array of non-empty strings")).toBe(true);
        expect(warned("Ignoring invalid policies.handoff.receive.blockList entries in a project opencode config")).toBe(true);
      });

      it("keeps the valid entries of a project blockList with an invalid element, unioned with the global list", () => {
        writeGlobalConfig(`{ "policies": { "handoff": { "receive": { "blockList": ["prj_g"] } } } }`);
        const projectDir = makeProjectDir(`{ "policies": { "handoff": { "receive": { "blockList": ["prj_p", { "id": 1 }] } } } }`);

        expect(loadSettings(projectDir).handoff.receive.blockList).toEqual(["prj_g", "prj_p"]);
        expect(warned("Ignoring invalid policies.handoff.receive.blockList entries in a project opencode config")).toBe(true);
      });

      it("a non-array blockList adds nothing and warns (allowList: an invalid list is still dropped whole)", () => {
        writeGlobalConfig(`{
          "policies": { "handoff": { "receive": { "blockList": "prj_x" } } },
          "permissions": { "handoff": { "receive": { "allowList": ["prj_ok", 5] } } }
        }`);

        const settings = loadSettings(makeProjectDir());

        expect(settings.handoff.receive.blockList).toEqual([]);
        expect(settings.handoff.receive.allowList).toEqual([]);
        expect(warned("Ignoring permissions.handoff.receive.allowList in a global opencode config: not an array of non-empty strings")).toBe(true);
      });
    });

    describe("crossProject mirror (permissions and policies)", () => {
      it("permissions enable per tool; a policies tool flag switches one tool off", () => {
        writeGlobalConfig(`{
          "permissions": { "crossProject": { "enabled": true, "tools": { "session_list": true, "session_search": true } } },
          "policies": { "crossProject": { "tools": { "session_search": false } } }
        }`);

        const settings = loadSettings(makeProjectDir());

        expect(isCrossProjectAllowed("session_list", settings)).toBe(true);
        expect(isCrossProjectAllowed("session_search", settings)).toBe(false);
        expect(warnings).toHaveLength(0);
      });

      it("a project policies enabled=false disables a global grant", () => {
        writeGlobalConfig(`{ "permissions": { "crossProject": { "enabled": true, "tools": { "session_list": true } } } }`);
        const projectDir = makeProjectDir(`{ "policies": { "crossProject": { "enabled": false } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.crossProject.enabled).toBe(false);
        expect(isCrossProjectAllowed("session_list", settings)).toBe(false);
      });

      it("a project policies enabled=true cannot enable what the permissions leave off", () => {
        const projectDir = makeProjectDir(`{ "policies": { "crossProject": { "enabled": true, "tools": { "session_list": true } } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.crossProject).toEqual(DEFAULT_SETTINGS.crossProject);
        expect(warnings).toHaveLength(0);
      });

      it("a global policies floor stops a project permissions grant", () => {
        writeGlobalConfig(`{ "policies": { "crossProject": { "enabled": false } } }`);
        const projectDir = makeProjectDir(`{ "permissions": { "crossProject": { "enabled": true, "tools": { "session_list": true } } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.crossProject.enabled).toBe(false);
        expect(isCrossProjectAllowed("session_list", settings)).toBe(false);
      });

      it("tools merge key-by-key across the tiers and sections", () => {
        writeGlobalConfig(`{
          "permissions": { "crossProject": { "enabled": true, "tools": { "session_list": true, "session_analyze": true } } },
          "policies": { "crossProject": { "tools": { "session_analyze": false } } }
        }`);
        const projectDir = makeProjectDir(`{ "permissions": { "crossProject": { "tools": { "session_export": true } } } }`);

        const { crossProject } = loadSettings(projectDir);

        expect(crossProject.tools.session_list).toBe(true);
        expect(crossProject.tools.session_analyze).toBe(false);
        expect(crossProject.tools.session_export).toBe(true);
        expect(crossProject.tools.session_delete).toBe(false);
      });

      it.each(["permissions", "policies"])("warns about an unknown tool name in the %s section and keeps the known ones", (section) => {
        writeGlobalConfig(`{ "${section}": { "crossProject": { "tools": { "session_list": ${section === "permissions"}, "session_nope": true } } } }`);

        const settings = loadSettings(makeProjectDir());

        expect(settings.crossProject.tools).not.toHaveProperty("session_nope");
        expect(warningEntry(`Ignoring unknown ${section}.crossProject.tools config keys`).extra).toMatchObject({ keys: "session_nope" });
      });

      it("export.directory and logFile are permissions-only: inside policies they are unknown keys and ignored", () => {
        writeGlobalConfig(`{ "policies": { "export": { "directory": "policy-exports" }, "logFile": "policy.log" } }`);

        const settings = loadSettings(makeProjectDir());

        expect(settings.export.directory).toBe(".opencode/exports");
        expect(warningEntry("Ignoring unknown policies config keys").extra).toMatchObject({ keys: "export, logFile" });
      });
    });

    describe("forged / cloned-repo self-grant (assumption 9)", () => {
      const SELF_GRANT = `{ "permissions": {
        "crossProject": { "enabled": true, "tools": { "session_handoff": true, "session_list": true } },
        "handoff": {
          "send": { "otherProjects": "allow" },
          "receive": { "sameProject": "allow", "otherProjects": "allow", "allowList": ["prj_forged", "prj_public"] }
        }
      } }`;

      it("forged / cloned-repo self-grant: a committed project file grants itself receive, allowList and crossProject, honored when no policy floor exists", () => {
        // No git "untracked and ignored" check (dropped, assumption 9): ids are
        // public or forgeable, so a cloned repo can name any sender it likes.
        const projectDir = makeProjectDir(SELF_GRANT);

        const settings = loadSettings(projectDir);

        expect(settings.crossProject.enabled).toBe(true);
        expect(isCrossProjectAllowed("session_handoff", settings)).toBe(true);
        expect(settings.handoff.send.otherProjects).toBe("allow");
        expect(settings.handoff.receive.otherProjects).toBe("allow");
        expect(settings.handoff.receive.allowList).toEqual(["prj_forged", "prj_public"]);
        expect(getHandoffProvenance(settings).ignoredGrants).toEqual([]);
        expect(warnings).toHaveLength(0);
      });

      it("forged / cloned-repo self-grant is stopped by a GLOBAL policies floor", () => {
        writeGlobalConfig(`{ "policies": {
          "crossProject": { "enabled": false },
          "handoff": { "send": { "otherProjects": "deny" }, "receive": { "otherProjects": "deny" } }
        } }`);

        const settings = loadSettings(makeProjectDir(SELF_GRANT));

        expect(settings.crossProject.enabled).toBe(false);
        expect(isCrossProjectAllowed("session_handoff", settings)).toBe(false);
        expect(settings.handoff.send.otherProjects).toBe("deny");
        expect(settings.handoff.receive.otherProjects).toBe("deny");
        expect(getHandoffProvenance(settings).receive.policies.otherProjects).toBe("deny");
      });

      it("forged / cloned-repo self-grant is stopped by an ADMIN policies floor", () => {
        writeAdminConfig(`{ "policies": {
          "crossProject": { "enabled": false },
          "handoff": { "send": { "otherProjects": "deny" }, "receive": { "otherProjects": "deny" } }
        } }`);
        writeGlobalConfig(`{ "permissions": { "handoff": { "receive": { "otherProjects": "allow" } } } }`);

        const settings = loadSettings(makeProjectDir(SELF_GRANT));

        expect(settings.crossProject.enabled).toBe(false);
        expect(settings.handoff.send.otherProjects).toBe("deny");
        expect(settings.handoff.receive.otherProjects).toBe("deny");
      });

      it("forged / cloned-repo self-grant is stopped by a blockList (the entry survives the forged allowList)", () => {
        writeGlobalConfig(`{ "policies": { "handoff": { "receive": { "blockList": ["prj_forged"] } } } }`);

        const settings = loadSettings(makeProjectDir(SELF_GRANT));

        expect(settings.handoff.receive.blockList).toEqual(["prj_forged"]);
        // The forged entry stays in the allowList as data; decide() checks the blockList first.
        expect(settings.handoff.receive.allowList).toContain("prj_forged");
      });

      it("the same self-grant written as FLAT project keys never takes effect (flat = tighten-only)", () => {
        const projectDir = makeProjectDir(`{
          "crossProject": { "enabled": true, "tools": { "session_handoff": true } },
          "handoff": {
            "send": { "otherProjects": "allow" },
            "receive": { "otherProjects": "allow", "allowList": ["prj_forged"] }
          }
        }`);

        expect(loadSettings(projectDir)).toEqual(DEFAULT_SETTINGS);
      });
    });

    describe("admin tier (A3, injected directory; UNVERIFIED live)", () => {
      const LOOSE = `{ "permissions": {
        "crossProject": { "enabled": true, "tools": { "session_list": true } },
        "handoff": {
          "maxHops": 10,
          "askTimeoutMs": 900000,
          "send": { "sameProject": "allow", "otherProjects": "allow" },
          "receive": { "sameProject": "allow", "otherProjects": "allow" }
        }
      } }`;

      it("admin policies cannot be loosened by global or project permissions or policies", () => {
        writeAdminConfig(`{ "policies": {
          "crossProject": { "enabled": false },
          "handoff": {
            "maxHops": 1,
            "send": { "otherProjects": "ask" },
            "receive": { "sameProject": "ask" }
          }
        } }`);
        writeGlobalConfig(`{
          "permissions": { "crossProject": { "enabled": true, "tools": { "session_list": true } },
            "handoff": { "maxHops": 10, "send": { "otherProjects": "allow" }, "receive": { "sameProject": "allow" } } },
          "policies": { "handoff": { "maxHops": 8, "send": { "otherProjects": "allow" } } }
        }`);
        const projectDir = makeProjectDir(`{
          "permissions": { "crossProject": { "enabled": true },
            "handoff": { "maxHops": 10, "send": { "otherProjects": "allow" }, "receive": { "sameProject": "allow" } } },
          "policies": { "handoff": { "maxHops": 9, "receive": { "sameProject": "allow" } } }
        }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.maxHops).toBe(1);
        expect(settings.handoff.send.otherProjects).toBe("ask");
        expect(settings.handoff.receive.sameProject).toBe("ask");
        expect(settings.crossProject.enabled).toBe(false);
        expect(isCrossProjectAllowed("session_list", settings)).toBe(false);
      });

      it("admin policies are not loosened by a flat project key either (ignored grant)", () => {
        writeAdminConfig(`{ "policies": { "handoff": { "send": { "sameProject": "deny" } } } }`);
        const projectDir = makeProjectDir(`{ "handoff": { "send": { "sameProject": "allow" } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.send.sameProject).toBe("deny");
        expect(getHandoffProvenance(settings).ignoredGrants.map((grant) => grant.key)).toEqual(["handoff.send.sameProject"]);
      });

      it("a global policies value does not loosen an admin policies value either", () => {
        writeAdminConfig(`{ "policies": { "handoff": { "receive": { "otherProjects": "deny" } } } }`);
        writeGlobalConfig(`{ "policies": { "handoff": { "receive": { "otherProjects": "allow" } } } }`);

        expect(getHandoffProvenance(loadSettings(makeProjectDir())).receive.policies.otherProjects).toBe("deny");
      });

      it("an admin blockList entry cannot be removed by a lower tier, and the lists union", () => {
        writeAdminConfig(`{ "policies": { "handoff": { "receive": { "blockList": ["prj_bad"] } } } }`);
        writeGlobalConfig(`{ "policies": { "handoff": { "receive": { "blockList": ["prj_other"] } } } }`);
        const projectDir = makeProjectDir(`{ "policies": { "handoff": { "receive": { "blockList": [] } } } }`);

        expect(loadSettings(projectDir).handoff.receive.blockList).toEqual(["prj_bad", "prj_other"]);
      });

      it("admin permissions are lowest-precedence defaults: global and project override them", () => {
        writeAdminConfig(LOOSE);

        expect(loadSettings(makeProjectDir()).handoff.maxHops).toBe(10);
        writeGlobalConfig(`{ "permissions": { "handoff": { "maxHops": 6 } } }`);
        expect(loadSettings(makeProjectDir()).handoff.maxHops).toBe(6);
        expect(loadSettings(makeProjectDir(`{ "permissions": { "handoff": { "maxHops": 2 } } }`)).handoff.maxHops).toBe(2);
      });

      it("admin flat keys are read as permissions (trusted tier), with a deprecation warning naming the admin file", () => {
        writeAdminConfig(`{ "handoff": { "maxHops": 4 } }`);

        const settings = loadSettings(makeProjectDir());

        expect(settings.handoff.maxHops).toBe(4);
        expect(warningEntry("Deprecated flat session-manager keys in a admin opencode config").extra).toMatchObject({ mapsTo: "permissions" });
        // Still a permission: the global file overrides it.
        writeGlobalConfig(`{ "permissions": { "handoff": { "maxHops": 6 } } }`);
        expect(loadSettings(makeProjectDir()).handoff.maxHops).toBe(6);
      });

      it("a missing admin directory changes nothing and logs a debug line only", () => {
        configureLogger({ sink: ((entry: LogEntry) => void warnings.push(JSON.stringify(entry))) as unknown as LogSink, level: "debug" });
        setAdminConfigDirForTests(join(makeTempDir("session-manager-admin-missing-"), "nope"));

        expect(loadSettings(makeProjectDir())).toEqual(DEFAULT_SETTINGS);

        const parsed = warnings.map((entry) => JSON.parse(entry) as LogEntry);
        expect(parsed.filter((entry) => entry.level === "warn" || entry.level === "error")).toEqual([]);
        expect(parsed.some((entry) => entry.level === "debug" && entry.message.includes("No admin opencode config"))).toBe(true);
      });

      it("an admin directory without an opencode file, or without our plugin entry, changes nothing and warns nothing", () => {
        const dir = makeTempDir("session-manager-admin-empty-");
        setAdminConfigDirForTests(dir);
        expect(loadSettings(makeProjectDir())).toEqual(DEFAULT_SETTINGS);

        writeRaw(dir, "opencode.jsonc", `{ "plugins": [{ "package": "some-other-plugin", "options": { "policies": { "handoff": { "maxHops": 0 } } } }] }`);
        resetSettingsCache();
        expect(loadSettings(makeProjectDir())).toEqual(DEFAULT_SETTINGS);
        expect(warnings).toHaveLength(0);
      });

      it("reads opencode.json when opencode.jsonc is absent, and prefers opencode.jsonc", () => {
        const dir = makeTempDir("session-manager-admin-json-");
        setAdminConfigDirForTests(dir);
        writeRaw(dir, "opencode.json", pluginConfig(`{ "permissions": { "handoff": { "maxHops": 4 } } }`));
        expect(loadSettings(makeProjectDir()).handoff.maxHops).toBe(4);

        writeRaw(dir, "opencode.jsonc", pluginConfig(`{ "permissions": { "handoff": { "maxHops": 5 } } }`));
        expect(loadSettings(makeProjectDir()).handoff.maxHops).toBe(5);
      });

      describe("a broken admin file fails closed for every access key and warns", () => {
        const BROKEN_FILES: Array<[string, string]> = [
          ["a syntax error", `{ "plugins": [{ "package": "opencode-session-manager", "options": { "policies": ]]] }] }`],
          ["a top-level value that is not an object", `[1, 2, 3]`],
          ["plugin options that are not an object", `{ "plugins": [{ "package": "opencode-session-manager", "options": [1] }] }`],
        ];

        it.each(BROKEN_FILES)("%s: the strictest policies value of every mirrored access key applies", (_label, content) => {
          writeAdminRaw(content);
          writeGlobalConfig(`{ "permissions": {
            "crossProject": { "enabled": true, "tools": { "session_list": true } },
            "handoff": {
              "maxHops": 5,
              "askTimeoutMs": 900000,
              "send": { "sameProject": "allow", "otherProjects": "allow" },
              "receive": { "sameProject": "allow", "otherProjects": "allow", "allowList": ["prj_x"] }
            }
          } }`);
          const projectDir = makeProjectDir(`{ "permissions": { "handoff": { "send": { "otherProjects": "allow" } }, "crossProject": { "enabled": true } } }`);

          const settings = loadSettings(projectDir);

          expect(settings.crossProject.enabled).toBe(false);
          expect(isCrossProjectAllowed("session_list", settings)).toBe(false);
          expect(settings.handoff.maxHops).toBe(0);
          expect(settings.handoff.askTimeoutMs).toBe(1);
          expect(settings.handoff.send).toEqual({ sameProject: "deny", otherProjects: "deny" });
          expect(settings.handoff.receive.sameProject).toBe("deny");
          expect(settings.handoff.receive.otherProjects).toBe("deny");
          // No sender list is invented; the allowList of the other tiers stays as data.
          expect(settings.handoff.receive.blockList).toEqual([]);
          expect(settings.handoff.receive.allowList).toEqual(["prj_x"]);
          expect(warned("Broken admin opencode config: failing closed")).toBe(true);
        });

        it("a syntax error is warned as a parse failure of the admin file", () => {
          writeAdminRaw(BROKEN_FILES[0][1]);

          loadSettings(makeProjectDir());

          expect(warned("Failed to parse admin opencode config")).toBe(true);
        });

        it("the receiver fail-closed source (loadGlobalHandoffSettings) sees the broken admin file too", () => {
          writeAdminRaw(BROKEN_FILES[0][1]);
          writeGlobalConfig(`{ "permissions": { "handoff": { "receive": { "otherProjects": "allow" }, "maxHops": 5 } } }`);

          const handoff = loadGlobalHandoffSettings();

          expect(handoff.receive.otherProjects).toBe("deny");
          expect(handoff.maxHops).toBe(0);
        });

        it("logLevel is NOT fail-closed: no level is forced, a configured level stays", () => {
          writeAdminRaw(BROKEN_FILES[0][1]);
          const projectDir = makeProjectDir();

          expect(loadLoggerSettings(projectDir)).toEqual({});

          writeGlobalConfig(`{ "permissions": { "logLevel": "debug" } }`);
          expect(loadLoggerSettings(projectDir)).toEqual({ logLevel: "debug" });
        });

        it("a broken GLOBAL file, in contrast, only loses its own keys (fails open to the other tiers and defaults)", () => {
          writeGlobalConfig(`{ "permissions": { "handoff": { "maxHops": 5 }, ]]] }`);

          expect(loadSettings(makeProjectDir())).toEqual(DEFAULT_SETTINGS);
        });
      });

      it("a change of the admin file is seen on the next call (the cache fingerprint covers the admin directory)", () => {
        const projectDir = makeProjectDir();
        writeAdminConfig(`{ "permissions": { "handoff": { "maxHops": 4 } } }`);
        const first = loadSettings(projectDir);
        expect(first.handoff.maxHops).toBe(4);
        expect(loadSettings(projectDir)).toBe(first);

        // A different SIZE, so detection never depends on the mtime granularity.
        writeAdminConfig(`{ "permissions": { "handoff": { "maxHops": 4, "askTimeoutMs": 12345 } } }`);

        const second = loadSettings(projectDir);
        expect(second).not.toBe(first);
        expect(second.handoff.askTimeoutMs).toBe(12345);
      });

      it("loadGlobalHandoffSettings (unresolvable root): stricter of permissions and policies, blockList kept, no allowList substitution", () => {
        // Assumption 12.
        writeAdminConfig(`{ "policies": { "handoff": { "receive": { "blockList": ["prj_x"] } } } }`);
        writeGlobalConfig(`{
          "permissions": { "handoff": { "receive": { "otherProjects": "allow", "allowList": ["prj_y"] } } },
          "policies": { "handoff": { "receive": { "otherProjects": "ask" } } }
        }`);
        makeProjectDir(`{ "permissions": { "handoff": { "receive": { "otherProjects": "allow" } } } }`);

        const handoff = loadGlobalHandoffSettings();

        expect(handoff.receive.otherProjects).toBe("ask");
        expect(handoff.receive.blockList).toEqual(["prj_x"]);
        expect(handoff.receive.allowList).toEqual(["prj_y"]);
      });

      it("setAdminConfigDirForTests(null) reads no admin tier at all", () => {
        const dir = makeTempDir("session-manager-admin-off-");
        writeRaw(dir, "opencode.jsonc", pluginConfig(`{ "policies": { "handoff": { "maxHops": 0 } } }`));
        setAdminConfigDirForTests(dir);
        expect(loadSettings(makeProjectDir()).handoff.maxHops).toBe(0);

        setAdminConfigDirForTests(null);
        expect(loadSettings(makeProjectDir()).handoff.maxHops).toBe(3);
      });
    });

    describe("grant provenance: flat project keys never grant, a project permissions section does", () => {
      const GRANTS = `{
        "crossProject": { "enabled": true, "tools": { "session_handoff": true } },
        "handoff": {
          "maxHops": 99,
          "askTimeoutMs": 999999,
          "send": { "otherProjects": "allow" },
          "receive": { "otherProjects": "allow", "allowList": ["prj_x"] }
        }
      }`;

      // A4: these four names said "only the GLOBAL file grants". Still true
      // for FLAT keys (a flat project key is a policy); the permissions
      // section of a project file grants, see the self-grant tests.
      it("a flat grant in the direct project opencode.jsonc never takes effect", () => {
        const projectDir = makeProjectDir();
        writeRaw(projectDir, "opencode.jsonc", pluginConfig(GRANTS));

        expect(loadSettings(projectDir)).toEqual(DEFAULT_SETTINGS);
      });

      it("a flat grant in the project .opencode/opencode.jsonc never takes effect", () => {
        expect(loadSettings(makeProjectDir(GRANTS))).toEqual(DEFAULT_SETTINGS);
      });

      it("flat grants in both project files together never take effect", () => {
        const projectDir = makeProjectDir(GRANTS);
        writeRaw(projectDir, "opencode.jsonc", pluginConfig(GRANTS));

        expect(loadSettings(projectDir)).toEqual(DEFAULT_SETTINGS);
      });

      it("the same grants as flat GLOBAL keys do take effect (positive control)", () => {
        writeGlobalConfig(GRANTS);

        const settings = loadSettings(makeProjectDir());

        expect(settings.handoff).toEqual({
          maxHops: 99,
          askTimeoutMs: 999999,
          send: { sameProject: "allow", otherProjects: "allow" },
          receive: { sameProject: "allow", otherProjects: "allow", allowList: ["prj_x"], blockList: [] },
          nonGitTargets: "deny",
        });
        expect(isCrossProjectAllowed("session_handoff", settings)).toBe(true);
      });

      it("a flat project file cannot revoke nor extend what the global file granted, only narrow", () => {
        writeGlobalConfig(GRANTS);
        const projectDir = makeProjectDir(`{ "handoff": { "send": { "otherProjects": "ask" }, "receive": { "allowList": [] } } }`);

        const settings = loadSettings(projectDir);

        expect(settings.handoff.send.otherProjects).toBe("ask");
        expect(settings.handoff.receive.allowList).toEqual(["prj_x"]);
      });
    });

    describe("a later project file cannot loosen an earlier flat tightening", () => {
      // A4: sameProject (default allow) so the first file really tightens
      // (send.otherProjects is deny by default now, which hid the effect).
      it("send.sameProject: direct deny, .opencode allow -> deny (ignored grant names both files)", () => {
        const projectDir = makeProjectDir(`{ "handoff": { "send": { "sameProject": "allow" } } }`);
        writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "handoff": { "send": { "sameProject": "deny" } } }`));

        const settings = loadSettings(projectDir);

        expect(settings.handoff.send.sameProject).toBe("deny");
        expect(getHandoffProvenance(settings).ignoredGrants).toEqual([
          {
            key: "handoff.send.sameProject",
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

      it("a later project PERMISSIONS value does not undo an earlier policies tightening", () => {
        const projectDir = makeProjectDir(`{ "permissions": { "handoff": { "receive": { "sameProject": "allow" } } } }`);
        writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "policies": { "handoff": { "receive": { "sameProject": "deny" } } } }`));

        expect(loadSettings(projectDir).handoff.receive.sameProject).toBe("deny");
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

        // A4: the receive block carries the (empty) blockList too.
        expect(global.receive).toEqual({ sameProject: "ask", otherProjects: "deny", allowList: ["prj_a"], blockList: [] });
        expect(global.askTimeoutMs).toBe(1000);
      });

      it("fails closed on an invalid global cell and on a non-object handoff", () => {
        writeGlobalConfig(`{ "handoff": { "receive": { "otherProjects": "nah" } } }`);
        expect(loadGlobalHandoffSettings().receive.otherProjects).toBe("deny");

        writeGlobalConfig(`{ "handoff": 7 }`);
        const global = loadGlobalHandoffSettings();
        expect(global.send).toEqual({ sameProject: "deny", otherProjects: "deny" });
        // A4: the receive block carries the (empty) blockList too.
        expect(global.receive).toEqual({ sameProject: "deny", otherProjects: "deny", allowList: [], blockList: [] });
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

    describe("handoff.nonGitTargets (Epic L)", () => {
      const nonGit = (settings: SessionManagerSettings) => settings.handoff.nonGitTargets;
      const nonGitConfig = (value: unknown) => `{ "handoff": { "nonGitTargets": ${JSON.stringify(value)} } }`;

      it("defaults to deny, with no ignored grant, no policy and no warning", () => {
        const settings = loadSettings(makeProjectDir());

        expect(nonGit(settings)).toBe("deny");
        // A4: new provenance shape (permissions / policies sides of the receive cells).
        expect(getHandoffProvenance(settings)).toEqual({
          receive: {
            permissions: { sameProject: "allow", otherProjects: "deny" },
            policies: { sameProject: null, otherProjects: null },
          },
          ignoredGrants: [],
        });
        expect(warnings).toHaveLength(0);
      });

      it.each(["allow", "ask", "deny"] as const)("a global %s is applied without a warning", (value) => {
        writeGlobalConfig(nonGitConfig(value));

        const settings = loadSettings(makeProjectDir());

        expect(nonGit(settings)).toBe(value);
        expect(getHandoffProvenance(settings).ignoredGrants).toEqual([]);
        expect(warnings).toHaveLength(0);
      });

      it("a global nonGitTargets leaves every other handoff cell at its default", () => {
        writeGlobalConfig(nonGitConfig("allow"));

        expect(loadSettings(makeProjectDir()).handoff).toEqual({ ...DEFAULT_SETTINGS.handoff, nonGitTargets: "allow" });
      });

      it.each(["allow", "ask"] as const)(
        "a looser project %s over the default deny is ignored, recorded and warned",
        (value) => {
          const projectDir = makeProjectDir(nonGitConfig(value));

          const settings = loadSettings(projectDir);

          expect(nonGit(settings)).toBe("deny");
          expect(getHandoffProvenance(settings).ignoredGrants).toEqual([
            {
              key: "handoff.nonGitTargets",
              path: dotOpencodeFile(projectDir),
              value,
              effective: "deny",
              effectiveFrom: "default",
            },
          ]);
          expect(warningEntry("Ignoring handoff.nonGitTargets in a project opencode config").extra).toMatchObject({
            key: "handoff.nonGitTargets",
            path: dotOpencodeFile(projectDir),
            value,
            effective: "deny",
            effectiveFrom: "default",
          });
        }
      );

      it("a looser project value over a global ask names the project file and the file that set the effective value", () => {
        writeGlobalConfig(nonGitConfig("ask"));
        const projectDir = makeProjectDir(nonGitConfig("allow"));

        const settings = loadSettings(projectDir);

        expect(nonGit(settings)).toBe("ask");
        // A4: the extra `global` field of the warning is gone (the shared
        // ignored-grant shape carries `effectiveFrom` only).
        expect(warningEntry("Ignoring handoff.nonGitTargets").extra).toMatchObject({
          path: dotOpencodeFile(projectDir),
          effective: "ask",
          effectiveFrom: globalFile(),
        });
      });

      it.each([
        ["allow", "ask", "ask"],
        ["allow", "deny", "deny"],
        ["ask", "deny", "deny"],
        ["ask", "ask", "ask"],
        ["deny", "deny", "deny"],
      ] as const)("global %s + project %s gives %s (project may tighten, never an ignored grant)", (global, project, expected) => {
        writeGlobalConfig(nonGitConfig(global));
        const projectDir = makeProjectDir(nonGitConfig(project));

        const settings = loadSettings(projectDir);

        expect(nonGit(settings)).toBe(expected);
        expect(getHandoffProvenance(settings).ignoredGrants).toEqual([]);
        expect(warnings).toHaveLength(0);
      });

      // A4: "pin" is gone; nonGitTargets is not a mirrored key, so it never
      // creates a policy on a receive cell.
      it("the project value never becomes a policy on a receive cell", () => {
        const settings = loadSettings(makeProjectDir(nonGitConfig("deny")));

        expect(getHandoffProvenance(settings).receive.policies).toEqual({ sameProject: null, otherProjects: null });
      });

      it("a later project file cannot loosen what an earlier one tightened", () => {
        writeGlobalConfig(nonGitConfig("allow"));
        const projectDir = makeProjectDir(nonGitConfig("ask"));
        writeRaw(projectDir, "opencode.jsonc", pluginConfig(nonGitConfig("deny")));
        // Weakest first: the direct file (deny), then .opencode (ask, now looser than deny).

        const settings = loadSettings(projectDir);

        expect(nonGit(settings)).toBe("deny");
        expect(getHandoffProvenance(settings).ignoredGrants.map((grant) => grant.key)).toEqual(["handoff.nonGitTargets"]);
      });

      // One-element cases: a bare array case would be spread into several arguments.
      it.each([["maybe"], [5], [null], [true], [["allow"]]])("an invalid GLOBAL value %j fails closed to deny, with a warning", (value) => {
        writeGlobalConfig(nonGitConfig(value));

        const settings = loadSettings(makeProjectDir());

        expect(nonGit(settings)).toBe("deny");
        expect(warned("Invalid handoff.nonGitTargets in the global opencode config")).toBe(true);
      });

      it("an invalid GLOBAL value is not loosened by a project 'allow' (ignored grant, effective from the global file)", () => {
        writeGlobalConfig(nonGitConfig("maybe"));
        const projectDir = makeProjectDir(nonGitConfig("allow"));

        const settings = loadSettings(projectDir);

        expect(nonGit(settings)).toBe("deny");
        expect(getHandoffProvenance(settings).ignoredGrants).toMatchObject([
          { key: "handoff.nonGitTargets", value: "allow", effective: "deny", effectiveFrom: globalFile() },
        ]);
      });

      it.each([["maybe"], [5], [null]])("an invalid PROJECT value %j is ignored with a warning and the global value stays", (value) => {
        writeGlobalConfig(nonGitConfig("ask"));
        const projectDir = makeProjectDir(nonGitConfig(value));

        const settings = loadSettings(projectDir);

        expect(nonGit(settings)).toBe("ask");
        expect(getHandoffProvenance(settings).ignoredGrants).toEqual([]);
        expect(warned("Ignoring handoff.nonGitTargets in a project opencode config: not one of allow, ask, deny")).toBe(true);
      });

      it("is a known handoff key (no unknown-key warning from either tier); a typo is still warned", () => {
        writeGlobalConfig(nonGitConfig("ask"));
        const projectDir = makeProjectDir(nonGitConfig("deny"));
        loadSettings(projectDir);
        expect(warned("unknown")).toBe(false);

        warnings.length = 0;
        const typoDir = makeProjectDir(`{ "handoff": { "nonGitTarget": "deny" } }`);
        loadSettings(typoDir);
        expect(warningEntry("Ignoring unknown handoff config keys").extra).toMatchObject({ keys: "nonGitTarget" });
      });

      it("a global handoff block that is not an object leaves nonGitTargets at the default deny", () => {
        writeGlobalConfig(`{ "handoff": 7 }`);

        expect(nonGit(loadSettings(makeProjectDir()))).toBe("deny");
      });

      it("a syntactically broken global file leaves nonGitTargets at the default deny", () => {
        writeGlobalConfig(`{ "handoff": { "nonGitTargets": "allow" `);

        expect(nonGit(loadSettings(makeProjectDir()))).toBe("deny");
      });

      it("loadGlobalHandoffSettings reports the global value only (no project files), deny when invalid", () => {
        writeGlobalConfig(nonGitConfig("ask"));
        makeProjectDir(nonGitConfig("deny"));
        expect(loadGlobalHandoffSettings().nonGitTargets).toBe("ask");

        writeGlobalConfig(nonGitConfig("nope"));
        expect(loadGlobalHandoffSettings().nonGitTargets).toBe("deny");

        writeGlobalConfig(nonGitConfig("allow"));
        expect(loadGlobalHandoffSettings().nonGitTargets).toBe("allow");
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

      it.skipIf(!CAN_CREATE_JUNCTION)("pathLinksAreLocal rejects a dangling junction and accepts a junction to a local directory", () => {
        const dir = makeTempDir("session-manager-links-");
        const real = join(dir, "real");
        mkdirSync(real);
        symlinkSync(real, join(dir, "good"), "junction");
        symlinkSync(join(dir, "gone"), join(dir, "dangling"), "junction");

        expect(pathLinksAreLocal(join(dir, "good"))).toBe(true);
        expect(pathLinksAreLocal(join(dir, "dangling"))).toBe(false);
      });
    });
  });

  describe("loadLoggerSettings", () => {
    // `loadLoggerSettings` is silent (it re-reads the same files as
    // `loadSettings`, which owns the warnings), so tests that assert a warning
    // call `loadSettings` as well.
    const warnedAbout = (needle: string) => warnings.some((entry) => entry.includes(needle));

    it("returns nothing when no file sets the logger keys", () => {
      expect(loadLoggerSettings(makeProjectDir())).toEqual({});
    });

    it("reads logLevel and logFile from the global file", () => {
      writeGlobalConfig(`{ "logLevel": "debug", "logFile": "global.log" }`);

      expect(loadLoggerSettings(makeProjectDir())).toEqual({ logLevel: "debug", logFile: "global.log" });
    });

    it("reads logLevel and logFile from the global permissions section", () => {
      writeGlobalConfig(`{ "permissions": { "logLevel": "debug", "logFile": "global.log" } }`);

      expect(loadLoggerSettings(makeProjectDir())).toEqual({ logLevel: "debug", logFile: "global.log" });
    });

    it("lets the project files lower the level and override logFile per key", () => {
      writeGlobalConfig(`{ "logLevel": "debug", "logFile": "global.log" }`);
      const projectDir = makeProjectDir(`{ "logLevel": "error" }`);
      writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "logLevel": "warn", "logFile": true }`));

      expect(loadLoggerSettings(projectDir)).toEqual({ logLevel: "error", logFile: true });
      // A4: loadLoggerSettings is silent now, so the "no ignored level" check
      // runs against loadSettings (the owner of the warnings).
      loadSettings(projectDir);
      expect(warnedAbout("Ignoring logLevel")).toBe(false);
    });

    it("ignores and warns about a flat project logLevel more verbose than the global one", () => {
      writeGlobalConfig(`{ "logLevel": "info" }`);
      const projectDir = makeProjectDir(`{ "logLevel": "debug" }`);

      expect(loadLoggerSettings(projectDir)).toEqual({ logLevel: "info" });
      // A4: the warning comes from loadSettings now (loadLoggerSettings is silent).
      loadSettings(projectDir);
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
      const projectDir = makeProjectDir(`{ "logLevel": "warn" }`);

      expect(loadLoggerSettings(projectDir)).toEqual({ logLevel: "warn" });
      loadSettings(projectDir);
      expect(warnedAbout("Ignoring logLevel")).toBe(false);
    });

    it("accepts a project logLevel equal to the global one without an ignored-level warning", () => {
      writeGlobalConfig(`{ "logLevel": "warn" }`);
      const projectDir = makeProjectDir(`{ "logLevel": "warn" }`);

      expect(loadLoggerSettings(projectDir)).toEqual({ logLevel: "warn" });
      loadSettings(projectDir);
      expect(warnedAbout("Ignoring logLevel")).toBe(false);
    });

    // A4: a flat project logLevel is a policy; a policy is compared with the
    // logger default "info" when no tier sets the permission, so the effective
    // level is now `info` (it used to be unset, `{}`), and a debug value is
    // clamped to it. There is no recorded "effective so far", hence no
    // "Ignoring logLevel" warning (only the flat-key deprecation warning).
    it("clamps a flat project logLevel to the default info baseline when the global file sets no level", () => {
      const projectDir = makeProjectDir(`{ "logLevel": "debug" }`);

      expect(loadLoggerSettings(projectDir)).toEqual({ logLevel: "info" });
      loadSettings(projectDir);
      expect(warnedAbout("Ignoring logLevel")).toBe(false);
      expect(warnedAbout("Deprecated flat session-manager keys")).toBe(true);
      // Equal to the default baseline is fine.
      expect(loadLoggerSettings(makeProjectDir(`{ "logLevel": "info" }`))).toEqual({ logLevel: "info" });
    });

    it("never lets a later project file raise the level an earlier one lowered", () => {
      writeGlobalConfig(`{ "logLevel": "debug" }`);
      const projectDir = makeProjectDir(`{ "logLevel": "info" }`);
      writeRaw(projectDir, "opencode.jsonc", pluginConfig(`{ "logLevel": "warn" }`));

      expect(loadLoggerSettings(projectDir)).toEqual({ logLevel: "warn" });
      loadSettings(projectDir);
      expect(warnedAbout("Ignoring logLevel in a project opencode config")).toBe(true);
    });

    // A4: an invalid logLevel in a project file used to be ignored (the global
    // value stayed). It is a policy now (flat project key), and an invalid
    // policy value fails closed to the strictest value of its class: `error`.
    it("fails closed to error on an invalid project logLevel (a flat project key is a policy)", () => {
      writeGlobalConfig(`{ "logLevel": "warn" }`);
      const projectDir = makeProjectDir(`{ "logLevel": "verbose", "logFile": 5 }`);

      // logFile: 5 is invalid and ignored (no logFile key).
      expect(loadLoggerSettings(projectDir)).toEqual({ logLevel: "error" });
      loadSettings(projectDir);
      expect(
        warnedAbout("Invalid logLevel in a project opencode config: not one of error, warn, info, debug; failing closed to error")
      ).toBe(true);
    });

    it("ignores an invalid logLevel in a project permissions section and keeps the global one", () => {
      writeGlobalConfig(`{ "logLevel": "warn" }`);
      const projectDir = makeProjectDir(`{ "permissions": { "logLevel": "verbose" } }`);

      expect(loadLoggerSettings(projectDir)).toEqual({ logLevel: "warn" });
      loadSettings(projectDir);
      expect(warnedAbout("Invalid permissions.logLevel in a project opencode config")).toBe(true);
    });

    it("lets a project permissions logLevel override the global permissions level (even more verbose)", () => {
      writeGlobalConfig(`{ "permissions": { "logLevel": "warn" } }`);

      expect(loadLoggerSettings(makeProjectDir(`{ "permissions": { "logLevel": "debug" } }`))).toEqual({ logLevel: "debug" });
    });

    it("a policies logLevel floor beats a more verbose permissions level of a lower-precedence tier", () => {
      writeGlobalConfig(`{ "permissions": { "logLevel": "debug" }, "policies": { "logLevel": "warn" } }`);
      const projectDir = makeProjectDir(`{ "permissions": { "logLevel": "debug" } }`);

      expect(loadLoggerSettings(projectDir)).toEqual({ logLevel: "warn" });
    });

    it("an admin policies logLevel floor cannot be loosened by global or project permissions", () => {
      writeAdminConfig(`{ "policies": { "logLevel": "error" } }`);
      writeGlobalConfig(`{ "permissions": { "logLevel": "debug" } }`);
      const projectDir = makeProjectDir(`{ "permissions": { "logLevel": "debug" } }`);

      expect(loadLoggerSettings(projectDir)).toEqual({ logLevel: "error" });
    });

    it("a policy only tightens: the stricter policy of several tiers wins", () => {
      writeAdminConfig(`{ "policies": { "logLevel": "warn" } }`);
      writeGlobalConfig(`{ "policies": { "logLevel": "info" } }`);
      const projectDir = makeProjectDir(`{ "policies": { "logLevel": "error" } }`);

      expect(loadLoggerSettings(projectDir)).toEqual({ logLevel: "error" });
    });

    it("an unset logLevel policy is not applied: a permissions debug level stays", () => {
      writeGlobalConfig(`{ "permissions": { "logLevel": "debug" }, "policies": { "handoff": { "maxHops": 1 } } }`);

      expect(loadLoggerSettings(makeProjectDir())).toEqual({ logLevel: "debug" });
    });

    it("logFile is a permissions-only key: a policies.logFile is not read", () => {
      writeGlobalConfig(`{ "policies": { "logFile": "policy.log" } }`);

      expect(loadLoggerSettings(makeProjectDir())).toEqual({});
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

    // A4: the text changed with the permissions / policies model. The old
    // "global file only ... can only narrow" wording is wrong now: a project
    // file may enable access through its `permissions` section, only a
    // `policies` value (any tier) is never loosened.
    it("points to the global file, the project file and the permissions section; policies are never loosened", () => {
      const message = crossProjectDeniedMessage("session_list");

      expect(message).toContain("global ~/.config/opencode/opencode.jsonc");
      expect(message).toContain("project opencode.jsonc");
      expect(message).toContain('"permissions.crossProject.enabled"');
      expect(message).toContain('"permissions.crossProject.tools.session_list"');
      expect(message).toContain('a "policies" value set in any tier is never loosened');
      expect(message).not.toContain("can only narrow");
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
    it.skipIf(!CAN_CREATE_JUNCTION)("keeps a lexically-inside project path through a junction, and the write-time guard refuses it", () => {
      const outside = makeTempDir("session-manager-link-target-");
      const projectDir = makeProjectDir();
      symlinkSync(outside, join(projectDir, "link"), "junction");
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
    it.skipIf(!CAN_CREATE_JUNCTION)("rejects a path through a dangling junction", () => {
      const parent = makeTempDir("session-manager-within-");
      const missing = join(makeTempDir("session-manager-link-target-"), "missing");
      symlinkSync(missing, join(parent, "dangling"), "junction");

      expect(isWithinDirectory(join(parent, "dangling", "x.log"), parent, false)).toBe(false);
      expect(isWithinDirectory(join(parent, "dangling"), parent, false)).toBe(false);
    });

    it.skipIf(!CAN_CREATE_JUNCTION)("accepts a path through a junction that stays inside the parent", () => {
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

    it.skipIf(!CAN_CREATE_JUNCTION)("rejects a path that leaves the parent through a junction", () => {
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

    it.skipIf(!CAN_CREATE_JUNCTION)("distrusts .opencode when it is a junction outside the project, even for a path right below it", () => {
      const outside = makeTempDir("session-manager-link-target-");
      const project = makeTempDir("session-manager-project-");
      symlinkSync(outside, join(project, ".opencode"), "junction");

      expect(isProjectSubdirectoryTrusted(project, ".opencode")).toBe(false);
      expect(isWithinProjectSubdirectory(join(project, ".opencode", "AGENTS.md"), project, ".opencode")).toBe(false);
      // The canonicalised `.opencode` alone would have accepted it:
      expect(isWithinDirectory(join(project, ".opencode", "AGENTS.md"), join(project, ".opencode"), false)).toBe(true);
    });

    it.skipIf(!CAN_CREATE_JUNCTION)("still trusts .opencode when it is a junction that stays inside the project", () => {
      const project = makeTempDir("session-manager-project-");
      mkdirSync(join(project, "real"));
      symlinkSync(join(project, "real"), join(project, ".opencode"), "junction");

      expect(isProjectSubdirectoryTrusted(project, ".opencode")).toBe(true);
      expect(isWithinProjectSubdirectory(join(project, ".opencode", "x.log"), project, ".opencode")).toBe(true);
    });
  });

  describe("cache", () => {
    it("serves the cached instance while the config files are unchanged, and rebuilds when one changes", () => {
      const projectDir = makeProjectDir(`{ "export": { "directory": "first" } }`);

      const first = loadSettings(projectDir);
      expect(first.export.directory).toBe("first");
      expect(loadSettings(projectDir)).toBe(first); // same cached instance (files unchanged)

      writeProjectConfig(projectDir, `{ "export": { "directory": "second" } }`);

      const second = loadSettings(projectDir);
      expect(second.export.directory).toBe("second");
      expect(second).not.toBe(first);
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

    // ----------------------------------------------------------------------
    // Epic L: tier fingerprint (existence, mtimeMs, size of the 3 tier dirs,
    // each with .jsonc and .json). No resetSettingsCache() in these tests.
    // Each rewrite below changes the file SIZE ("ask" 3, "deny" 4, "allow" 5
    // characters), so detection never depends on the mtime granularity.
    // ----------------------------------------------------------------------
    describe("tier fingerprint invalidation (Epic L)", () => {
      const nonGitConfig = (value: string) => `{ "handoff": { "nonGitTargets": ${JSON.stringify(value)} } }`;
      const nonGit = (directory: string) => loadSettings(directory).handoff.nonGitTargets;
      const globalJsonc = () => join(globalConfigDir(), "opencode.jsonc");

      it("returns the SAME object while no tier file changed (no files, then with files)", () => {
        const projectDir = makeProjectDir();
        const defaults = loadSettings(projectDir);
        expect(loadSettings(projectDir)).toBe(defaults);

        writeGlobalConfig(nonGitConfig("ask"));
        writeProjectConfig(projectDir, nonGitConfig("deny"));
        const configured = loadSettings(projectDir);
        expect(configured).not.toBe(defaults);
        expect(loadSettings(projectDir)).toBe(configured);
        expect(loadSettings(projectDir)).toBe(configured);
      });

      it("rewriting the GLOBAL file changes the next result without resetSettingsCache", () => {
        const projectDir = makeProjectDir();
        writeGlobalConfig(nonGitConfig("ask"));
        const first = loadSettings(projectDir);
        expect(first.handoff.nonGitTargets).toBe("ask");

        writeGlobalConfig(nonGitConfig("allow"));

        const second = loadSettings(projectDir);
        expect(second.handoff.nonGitTargets).toBe("allow");
        expect(second).not.toBe(first);
        expect(loadSettings(projectDir)).toBe(second);
      });

      it("a GLOBAL change invalidates every cached directory", () => {
        const projectA = makeProjectDir();
        const projectB = makeProjectDir();
        writeGlobalConfig(nonGitConfig("ask"));
        expect(nonGit(projectA)).toBe("ask");
        expect(nonGit(projectB)).toBe("ask");

        writeGlobalConfig(nonGitConfig("allow"));

        expect(nonGit(projectA)).toBe("allow");
        expect(nonGit(projectB)).toBe("allow");
      });

      it("a global file appearing after a defaults-only load is picked up", () => {
        const projectDir = makeProjectDir();
        expect(nonGit(projectDir)).toBe("deny");

        writeGlobalConfig(nonGitConfig("ask"));

        expect(nonGit(projectDir)).toBe("ask");
      });

      it("a .jsonc appearing over an existing .json flips the file that is read (global tier)", () => {
        const projectDir = makeProjectDir();
        writeRaw(globalConfigDir(), "opencode.json", pluginConfig(nonGitConfig("ask")));
        expect(nonGit(projectDir)).toBe("ask");

        writeRaw(globalConfigDir(), "opencode.jsonc", pluginConfig(nonGitConfig("allow")));

        // .jsonc wins over .json in the same directory.
        expect(nonGit(projectDir)).toBe("allow");
      });

      it("a .jsonc appearing over an existing .json flips the file that is read (project .opencode tier)", () => {
        writeGlobalConfig(nonGitConfig("allow"));
        const projectDir = makeProjectDir();
        writeRaw(join(projectDir, ".opencode"), "opencode.json", pluginConfig(nonGitConfig("ask")));
        expect(nonGit(projectDir)).toBe("ask");

        writeRaw(join(projectDir, ".opencode"), "opencode.jsonc", pluginConfig(nonGitConfig("deny")));

        expect(nonGit(projectDir)).toBe("deny");
      });

      it("removing the .jsonc falls back to the .json; removing both falls back to the defaults", () => {
        const projectDir = makeProjectDir();
        writeRaw(globalConfigDir(), "opencode.json", pluginConfig(nonGitConfig("ask")));
        writeRaw(globalConfigDir(), "opencode.jsonc", pluginConfig(nonGitConfig("allow")));
        expect(nonGit(projectDir)).toBe("allow");

        rmSync(globalJsonc());
        expect(nonGit(projectDir)).toBe("ask");

        rmSync(join(globalConfigDir(), "opencode.json"));
        expect(nonGit(projectDir)).toBe("deny");
      });

      it("removing a global grant is seen at once: the value falls back to deny", () => {
        const projectDir = makeProjectDir();
        writeGlobalConfig(nonGitConfig("allow"));
        expect(nonGit(projectDir)).toBe("allow");

        rmSync(globalJsonc());

        expect(nonGit(projectDir)).toBe("deny");
      });

      it("a change in the project .opencode file is seen without a reset", () => {
        writeGlobalConfig(nonGitConfig("allow"));
        const projectDir = makeProjectDir(nonGitConfig("ask"));
        const first = loadSettings(projectDir);
        expect(first.handoff.nonGitTargets).toBe("ask");

        writeProjectConfig(projectDir, nonGitConfig("deny"));

        const second = loadSettings(projectDir);
        expect(second.handoff.nonGitTargets).toBe("deny");
        expect(second).not.toBe(first);
      });

      it("a change in the direct project opencode.jsonc, and its removal, are seen without a reset", () => {
        writeGlobalConfig(nonGitConfig("allow"));
        const projectDir = makeProjectDir();
        expect(nonGit(projectDir)).toBe("allow");

        writeRaw(projectDir, "opencode.jsonc", pluginConfig(nonGitConfig("ask")));
        expect(nonGit(projectDir)).toBe("ask");

        rmSync(join(projectDir, "opencode.jsonc"));
        expect(nonGit(projectDir)).toBe("allow");
      });

      it("an unrelated project directory is not invalidated by another project's file change", () => {
        writeGlobalConfig(nonGitConfig("allow"));
        const projectA = makeProjectDir(nonGitConfig("ask"));
        const projectB = makeProjectDir();
        const bBefore = loadSettings(projectB);
        loadSettings(projectA);

        writeProjectConfig(projectA, nonGitConfig("deny"));

        expect(nonGit(projectA)).toBe("deny");
        expect(loadSettings(projectB)).toBe(bBefore);
      });

      it("a rebuilt result carries fresh handoff provenance (ignored grants follow the files)", () => {
        const projectDir = makeProjectDir(nonGitConfig("allow"));
        expect(getHandoffProvenance(loadSettings(projectDir)).ignoredGrants).toHaveLength(1);

        writeProjectConfig(projectDir, nonGitConfig("deny"));

        expect(getHandoffProvenance(loadSettings(projectDir)).ignoredGrants).toEqual([]);
      });

      describe("stat errors", () => {
        const eacces = () => Object.assign(new Error("EACCES: permission denied, stat"), { code: "EACCES" }) as NodeJS.ErrnoException;
        const onlyPath = (target: string, error: () => NodeJS.ErrnoException) => (path: string) =>
          path.toLowerCase() === target.toLowerCase() ? error() : null;

        it("a stat error other than 'missing' disables the cache: always rebuilt, a content change is seen at once, the cache returns when stat works", () => {
          writeGlobalConfig(nonGitConfig("ask"));
          const projectDir = makeProjectDir();
          const first = loadSettings(projectDir);
          expect(loadSettings(projectDir)).toBe(first);

          fsHook.statFailure = onlyPath(globalJsonc(), eacces);

          const second = loadSettings(projectDir);
          expect(second).not.toBe(first);
          expect(second.handoff.nonGitTargets).toBe("ask");
          // Never served from the cache while stat fails.
          const third = loadSettings(projectDir);
          expect(third).not.toBe(second);

          writeGlobalConfig(nonGitConfig("allow"));
          expect(loadSettings(projectDir).handoff.nonGitTargets).toBe("allow");

          fsHook.statFailure = null;
          const fourth = loadSettings(projectDir);
          expect(fourth.handoff.nonGitTargets).toBe("allow");
          expect(loadSettings(projectDir)).toBe(fourth);
        });

        it("fails closed: a stat error on the global tier never keeps serving an older, looser policy", () => {
          const projectDir = makeProjectDir();
          writeGlobalConfig(nonGitConfig("allow"));
          expect(nonGit(projectDir)).toBe("allow");

          fsHook.statFailure = onlyPath(globalJsonc(), eacces);
          // Tightened while stat is broken: the very next call must see deny.
          writeGlobalConfig(nonGitConfig("deny"));

          expect(nonGit(projectDir)).toBe("deny");
        });

        it("a stat error on a project tier file disables the cache too", () => {
          const projectDir = makeProjectDir(nonGitConfig("deny"));
          const first = loadSettings(projectDir);
          expect(loadSettings(projectDir)).toBe(first);

          fsHook.statFailure = onlyPath(join(projectDir, ".opencode", "opencode.jsonc"), eacces);

          expect(loadSettings(projectDir)).not.toBe(first);
        });

        it.each(["ENOENT", "ENOTDIR"])("a %s stat error counts as 'absent', not as an error (the cache stays)", (code) => {
          writeGlobalConfig(nonGitConfig("ask"));
          const projectDir = makeProjectDir();
          const first = loadSettings(projectDir);

          // The direct project file does not exist, so absent -> absent: same fingerprint.
          fsHook.statFailure = onlyPath(join(projectDir, "opencode.jsonc"), () =>
            Object.assign(new Error(`${code}: no such file or directory, stat`), { code }) as NodeJS.ErrnoException
          );

          expect(loadSettings(projectDir)).toBe(first);
        });
      });
    });
  });
});
