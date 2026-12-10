/**
 * Epic L / L3: non-git target roots and the provisional Stage 1 decision of
 * the receiver-side handoff policy (`src/runtime/handoff-policy.ts`).
 *
 * Written from the behaviour spec of L1 (pessimistic pre-create decision for
 * a directory without a host-recorded binding) and L2 (non-git directory
 * fallback root, `handoff.nonGitTargets`), independent of the code author.
 *
 * Isolation: HOME/USERPROFILE point at a throwaway home, so the real global
 * `~/.config/opencode/opencode.jsonc` is never read and the "home directory"
 * gate is the throwaway home. Resolver-logic cases inject a root resolver
 * (`asDirectory` = non-git fallback root, `asGit` = git root) so no git
 * process is needed; the root-rule cases use real temp directories.
 *
 * Non-git cases need a temp directory with no `.git` entry on its path (a
 * dotfiles repo in the home directory would turn every "plain" directory into
 * a git directory). That is checked once; without it the groups are skipped
 * explicitly. Cases that need git, or the privilege to create junctions, are
 * skipped explicitly too.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse, sep } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  bindingKey,
  explainProjectRoot,
  lookupBinding,
  recordBinding,
  resetBindingCache,
  resolvePolicyRoot,
  resolveProjectRoot,
  resolveStage1ByDirectory,
  resolveStage2ByProjectId,
  UNBOUND_PROJECT_ID,
  compose,
  type Effect,
  type PolicyDecision,
  type PolicySender,
  type RootResolver,
  type Stage1Result,
} from "../../src/runtime/handoff-policy";
import { resetLogger } from "../../src/runtime/logger";
import {
  canonicalPath,
  getHandoffProvenance,
  loadSettings,
  resetSettingsCache,
  setAdminConfigDirForTests,
  stricterEffect,
  type SessionManagerSettings,
} from "../../src/runtime/settings";
import { CAN_CREATE_JUNCTION } from "../link-support";

const EFFECTS: Effect[] = ["allow", "ask", "deny"];

function hasGit(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore", timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}
const GIT_AVAILABLE = hasGit();

function hasDotGitOnPath(directory: string): boolean {
  for (let current = directory; ; ) {
    if (existsSync(join(current, ".git"))) {
      return true;
    }
    const parent = dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}
/** `true` when a plain directory under the temp dir really is "not a git directory". */
const TEMP_IS_GIT_FREE = !hasDotGitOnPath(realpathSync.native(tmpdir()));

/** Non-git fallback root: the directory itself is the project root. */
const asDirectory: RootResolver = (directory) => ({ root: directory, kind: "directory" });
/** Git root: the directory itself is the repository root (plain string = `git` kind). */
const asGit: RootResolver = (directory) => directory;

/** Narrow a Stage 1 result to a decision (`resolveStage1ByDirectory` never defers any more). */
function decided(result: Stage1Result): PolicyDecision {
  if (result.decision === "defer") {
    throw new Error("unexpected Stage 1 defer");
  }
  return result;
}

describe("handoff-policy: non-git roots and provisional Stage 1 (Epic L)", () => {
  const homeBackup = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  let root: string;
  let home: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "sm-hpng-")));
    home = join(root, "home");
    mkdirSync(home, { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    // No admin tier unless a test injects one: the real %ProgramData%\opencode must never be read.
    setAdminConfigDirForTests(null);
    resetSettingsCache();
    resetBindingCache();
  });

  afterEach(() => {
    process.env.HOME = homeBackup.HOME;
    process.env.USERPROFILE = homeBackup.USERPROFILE;
    // Restore the platform admin directory (the seam is module state).
    setAdminConfigDirForTests(undefined);
    resetSettingsCache();
    resetBindingCache();
    resetLogger();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  function pluginConfig(options: unknown): string {
    return JSON.stringify({ plugins: [{ package: "opencode-session-manager", options }] });
  }

  /**
   * Global file from `{ handoff: {...} }` (A4: the tests used flat keys, which
   * are deprecated and add a warning per file). Everything except
   * `handoff.nonGitTargets` goes into the `permissions` section; nonGitTargets
   * is a flat-only key (not part of either section) and stays flat.
   */
  function writeGlobal(options: { handoff: Record<string, unknown> }): void {
    const { nonGitTargets, ...permissions } = options.handoff;
    writeGlobalFull({
      permissions: { handoff: permissions },
      ...(nonGitTargets === undefined ? {} : { handoff: { nonGitTargets } }),
    });
  }

  /** Global file with the full plugin options. */
  function writeGlobalFull(options: unknown): void {
    const dir = join(home, ".config", "opencode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "opencode.jsonc"), pluginConfig(options), "utf8");
  }

  /** Admin (managed) file with the full plugin options, through the injected admin directory. */
  function writeAdmin(options: unknown): void {
    const dir = join(root, "admin");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "opencode.jsonc"), pluginConfig(options), "utf8");
    setAdminConfigDirForTests(dir);
  }

  function writeProject(directory: string, options: unknown): void {
    mkdirSync(join(directory, ".opencode"), { recursive: true });
    writeFileSync(join(directory, ".opencode", "opencode.jsonc"), pluginConfig(options), "utf8");
  }

  function makeDir(...parts: string[]): string {
    const dir = join(root, ...parts);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  function sender(projectID: string, rootDir: string | null, settingsDir: string): PolicySender {
    return { projectID, root: rootDir, settings: loadSettings(settingsDir) };
  }

  /** The gate named by a refused resolution; fails the test when the directory was accepted. */
  function refusal(directory: string): string {
    const result = explainProjectRoot(directory);
    if (result.ok) {
      throw new Error(`expected a refusal for ${directory}, got root ${result.root.root} (${result.root.kind})`);
    }
    return result.gate;
  }

  // ------------------------------------------------------------------------
  // explainProjectRoot / the non-git directory fallback root
  // ------------------------------------------------------------------------

  describe.skipIf(!TEMP_IS_GIT_FREE)("explainProjectRoot: non-git fallback root accepted", () => {
    it("a plain directory is its own root, kind directory (canonical path)", () => {
      const plain = makeDir("plain");

      const result = explainProjectRoot(plain);

      expect(result).toEqual({ ok: true, root: { root: realpathSync.native(plain), kind: "directory" } });
    });

    it("a nested plain directory is its OWN root, not its parent", () => {
      const nested = makeDir("plain", "deep", "er");

      const result = explainProjectRoot(nested);

      expect(result).toEqual({ ok: true, root: { root: realpathSync.native(nested), kind: "directory" } });
    });

    it("a subdirectory of the home directory is accepted (only the home directory itself is refused)", () => {
      const underHome = makeDir("home", "work");

      expect(explainProjectRoot(underHome)).toEqual({
        ok: true,
        root: { root: realpathSync.native(underHome), kind: "directory" },
      });
    });

    it("resolvePolicyRoot returns the same root; resolveProjectRoot (git only) returns null", () => {
      const plain = makeDir("plain");

      expect(resolvePolicyRoot(plain)).toEqual({ root: realpathSync.native(plain), kind: "directory" });
      expect(resolveProjectRoot(plain)).toBeNull();
    });

    it("the binding cache keys a non-git directory by its canonical directory", () => {
      const plain = makeDir("plain");
      recordBinding(plain, "prj_plain");

      expect(bindingKey(plain)).toBe(canonicalPath(plain));
      expect(lookupBinding(plain)).toEqual({ projectID: "prj_plain", root: realpathSync.native(plain) });
      // A sibling directory is a different key.
      expect(lookupBinding(makeDir("other"))).toBeUndefined();
    });
  });

  describe.skipIf(!GIT_AVAILABLE)("explainProjectRoot: a git repository stays a git root", () => {
    it("a repository and a directory below it resolve to kind git (never directory)", () => {
      const repo = makeDir("repo");
      execFileSync("git", ["init", "--quiet"], { cwd: repo, stdio: "ignore", timeout: 10_000, windowsHide: true });
      const nested = makeDir("repo", "src", "deep");

      for (const directory of [repo, nested]) {
        const result = explainProjectRoot(directory);
        expect(result.ok, directory).toBe(true);
        if (result.ok) {
          expect(result.root.kind, directory).toBe("git");
          expect(canonicalPath(result.root.root), directory).toBe(canonicalPath(repo));
        }
      }
      expect(resolveProjectRoot(nested)).not.toBeNull();
    });
  });

  describe("explainProjectRoot: every refused gate names itself", () => {
    it.each([
      ["a UNC path", "\\\\host\\share\\x"],
      ["an extended-length device path", "\\\\?\\C:\\x"],
      ["an NT object-namespace path", "\\??\\C:\\x"],
      ["a relative path", "relative/dir"],
      ["the empty string", ""],
    ])("lexical gate: %s", (_label, value) => {
      expect(refusal(value)).toMatch(/not a safe local absolute path/);
    });

    it("a missing path fails the git discovery pre-flight", () => {
      expect(refusal(join(root, "does-not-exist"))).toMatch(/pre-flight/);
    });

    it.skipIf(!TEMP_IS_GIT_FREE)("a file is not an existing directory", () => {
      const file = join(root, "afile.txt");
      writeFileSync(file, "x", "utf8");

      expect(refusal(file)).toMatch(/not an existing directory/);
    });

    it.skipIf(!TEMP_IS_GIT_FREE)("a filesystem root is refused", () => {
      const filesystemRoot = parse(root).root;

      expect(refusal(filesystemRoot)).toMatch(/filesystem root/);
    });

    it.skipIf(!TEMP_IS_GIT_FREE)("the home directory is refused", () => {
      expect(refusal(home)).toMatch(/home directory/);
    });

    it.skipIf(!TEMP_IS_GIT_FREE)("the home directory with a trailing separator is refused", () => {
      expect(refusal(`${home}${sep}`)).toMatch(/home directory/);
    });

    it.skipIf(!TEMP_IS_GIT_FREE || process.platform !== "win32")(
      "the home directory in another letter case is refused on Windows (case-insensitive file system)",
      () => {
        expect(refusal(home.toUpperCase())).toMatch(/home directory/);
        expect(refusal(home.toLowerCase())).toMatch(/home directory/);
      }
    );

    it.skipIf(!TEMP_IS_GIT_FREE || !CAN_CREATE_JUNCTION)("a junction alias of the home directory is refused", () => {
      const alias = join(root, "home-alias");
      symlinkSync(home, alias, "junction");

      expect(refusal(alias)).toMatch(/home directory/);
    });

    it("a hostile .git gitfile (UNC gitdir) fails the pre-flight", () => {
      const dir = makeDir("hostile");
      writeFileSync(join(dir, ".git"), "gitdir: \\\\host\\share\\x\n", "utf8");

      expect(refusal(dir)).toMatch(/pre-flight/);
    });

    it.each([
      ["a garbage .git file", "garbage\n"],
      ["an empty gitdir pointer", "gitdir:\n"],
      ["an oversized .git file (> 4 KiB)", `gitdir: ${"a".repeat(5000)}\n`],
      ["a .git file with a NUL byte", "gitdir: C:\\x\0y\n"],
    ])("an unreadable or invalid .git file fails the pre-flight: %s", (label, content) => {
      const dir = makeDir(`invalid-${label.replace(/\W+/g, "-")}`);
      writeFileSync(join(dir, ".git"), content, "utf8");

      expect(refusal(dir)).toMatch(/pre-flight/);
    });

    it.skipIf(!CAN_CREATE_JUNCTION)(".git as a junction fails the pre-flight", () => {
      const dir = makeDir("junctioned");
      const real = makeDir("real-git");
      symlinkSync(real, join(dir, ".git"), "junction");

      expect(refusal(dir)).toMatch(/pre-flight/);
    });

    it("an ancestor with a hostile .git gitfile fails the pre-flight for a plain child", () => {
      const parent = makeDir("hostile-parent");
      writeFileSync(join(parent, ".git"), "gitdir: \\\\host\\share\\x\n", "utf8");
      const child = makeDir("hostile-parent", "child");

      expect(refusal(child)).toMatch(/pre-flight/);
    });

    it.skipIf(!GIT_AVAILABLE)("an empty .git directory (a broken repository) never falls back to a directory root", () => {
      const dir = makeDir("broken");
      mkdirSync(join(dir, ".git"));

      expect(refusal(dir)).toMatch(/\.git entry exists/);
    });

    it.skipIf(!GIT_AVAILABLE)("a .git entry in an ANCESTOR also blocks the fallback for a plain subdirectory", () => {
      const parent = makeDir("broken-parent");
      mkdirSync(join(parent, ".git"));
      const child = makeDir("broken-parent", "a", "b");

      expect(refusal(child)).toMatch(/\.git entry exists/);
    });
  });

  // ------------------------------------------------------------------------
  // resolveStage1ByDirectory: provisional decisions
  // ------------------------------------------------------------------------

  describe("resolveStage1ByDirectory: provisional decision (no host-recorded binding)", () => {
    it("the sender's own root is the same project (presumed sender id), allow with the defaults", () => {
      const dir = makeDir("own");

      const result = decided(
        resolveStage1ByDirectory({ sender: sender("S", dir, dir), targetDirectory: dir, resolveRoot: asDirectory })
      );

      expect(result).toMatchObject({
        provisional: true,
        stage: 1,
        sameProject: true,
        targetProjectID: "S",
        decision: "allow",
        senderEffect: "allow",
        receiverEffect: "allow",
        nonGitTarget: false,
        nonGitTargetsEffect: null,
        receiverRoot: dir,
      });
    });

    it("handoff.nonGitTargets deny does not touch the sender's own non-git directory", () => {
      writeGlobal({ handoff: { nonGitTargets: "deny" } });
      const dir = makeDir("own");

      const result = decided(
        resolveStage1ByDirectory({ sender: sender("S", dir, dir), targetDirectory: dir, resolveRoot: asDirectory })
      );

      expect(result).toMatchObject({ decision: "allow", sameProject: true, nonGitTarget: false, nonGitTargetsEffect: null });
    });

    it("a different root is another project with the placeholder id, even below the sender's directory", () => {
      const own = makeDir("own");
      const sub = makeDir("own", "sub");
      const other = makeDir("other");

      for (const target of [other, sub]) {
        const result = decided(
          resolveStage1ByDirectory({ sender: sender("S", own, own), targetDirectory: target, resolveRoot: asDirectory })
        );
        expect(result, target).toMatchObject({
          provisional: true,
          sameProject: false,
          targetProjectID: UNBOUND_PROJECT_ID,
          receiverRoot: target,
          // A4: the default send.otherProjects is deny now (BREAKING, was ask).
          senderEffect: "deny",
          receiverEffect: "deny",
          decision: "deny",
          nonGitTarget: true,
          nonGitTargetsEffect: "deny",
        });
      }
      // A provisional decision never writes a binding.
      expect(lookupBinding(other, asDirectory)).toBeUndefined();
    });

    it("an unknown sender root classifies every target as another project", () => {
      const dir = makeDir("own");

      const result = decided(
        resolveStage1ByDirectory({ sender: sender("S", null, dir), targetDirectory: dir, resolveRoot: asDirectory })
      );

      expect(result).toMatchObject({ provisional: true, sameProject: false, targetProjectID: UNBOUND_PROJECT_ID });
    });

    it("an equal root with a git kind is the same project and never a non-git target", () => {
      const dir = makeDir("repo");

      const result = decided(
        resolveStage1ByDirectory({ sender: sender("S", dir, dir), targetDirectory: dir, resolveRoot: asGit })
      );

      expect(result).toMatchObject({ provisional: true, sameProject: true, decision: "allow", nonGitTarget: false });
    });

    describe("unresolvable root: fail closed with allowListIgnoredNoRoot", () => {
      const GRANT_EVERYTHING = {
        handoff: {
          send: { otherProjects: "allow" },
          receive: { otherProjects: "allow", allowList: ["S"] },
          nonGitTargets: "allow",
        },
      };

      it("a resolver that returns null", () => {
        writeGlobal(GRANT_EVERYTHING);
        const dir = makeDir("own");

        const result = decided(
          resolveStage1ByDirectory({
            sender: sender("S", dir, dir),
            targetDirectory: makeDir("target"),
            resolveRoot: () => null,
          })
        );

        expect(result).toMatchObject({
          provisional: true,
          sameProject: false,
          targetProjectID: UNBOUND_PROJECT_ID,
          receiverRoot: null,
          allowListHit: true,
          allowListIgnoredNoRoot: true,
          receiverEffect: "deny",
          decision: "deny",
          nonGitTarget: false,
          nonGitTargetsEffect: null,
        });
      });

      // FINDING (L3): the try/catch around `resolveRoot(...)` in
      // `resolveStage1ByDirectory` reads as "a throwing resolver counts as an
      // unresolvable root (fail closed)", but the binding lookup that runs
      // first (`lookupBindingEntry` -> `bindingKey`) calls the same resolver
      // unguarded, so the exception escapes instead. The default resolver
      // never throws, and the tool turns an exception into a refusal (nothing
      // is created), so this is not exploitable. The test pins the CURRENT
      // behaviour: the exception escapes, so the caller gets no decision
      // object at all (nothing that could allow a create). If the lookup is
      // later guarded so a throwing resolver yields the fail-closed deny, this
      // test must change to expect that decision.
      it("a resolver that throws makes the call throw: no decision object is returned", () => {
        writeGlobal(GRANT_EVERYTHING);
        const dir = makeDir("own");
        const s = sender("S", dir, dir);
        const target = makeDir("target");
        let calls = 0;

        expect(() =>
          resolveStage1ByDirectory({
            sender: s,
            targetDirectory: target,
            resolveRoot: () => {
              calls += 1;
              throw new Error("resolver exploded");
            },
          })
        ).toThrow("resolver exploded");

        // The unguarded binding lookup is the first and only resolver call: the catch below it is never reached.
        expect(calls).toBe(1);
        // Nothing was bound as a side effect.
        expect(lookupBinding(target, asDirectory)).toBeUndefined();
      });

      it("a receiver settings load failure is the same fail-closed policy", () => {
        writeGlobal(GRANT_EVERYTHING);
        const dir = makeDir("own");

        const result = decided(
          resolveStage1ByDirectory({
            sender: sender("S", dir, dir),
            targetDirectory: makeDir("target"),
            resolveRoot: asDirectory,
            loadReceiverSettings: () => {
              throw new Error("unreadable settings");
            },
          })
        );

        expect(result).toMatchObject({ receiverRoot: null, allowListIgnoredNoRoot: true, decision: "deny", nonGitTarget: false });
      });

      it("the fail-closed cell is never looser than the global receive cell", () => {
        writeGlobal({ handoff: { send: { otherProjects: "allow" }, receive: { otherProjects: "ask" } } });
        const dir = makeDir("own");

        const result = decided(
          resolveStage1ByDirectory({
            sender: sender("S", dir, dir),
            targetDirectory: makeDir("target"),
            resolveRoot: () => null,
          })
        );

        // Stricter of the code default (deny) and the global cell (ask).
        expect(result.receiverEffect).toBe("deny");
        expect(result.decision).toBe("deny");
      });
    });
  });

  describe.skipIf(!TEMP_IS_GIT_FREE)("resolveStage1ByDirectory with the default root rule on real directories", () => {
    it("the sender's own plain directory is the same project", () => {
      const dir = makeDir("own");
      const senderRoot = resolvePolicyRoot(dir)?.root ?? null;

      const result = decided(resolveStage1ByDirectory({ sender: sender("S", senderRoot, dir), targetDirectory: dir }));

      expect(result).toMatchObject({ provisional: true, sameProject: true, decision: "allow", nonGitTarget: false });
    });

    it("another plain directory and a subdirectory of the sender's one are other, non-git projects (default deny)", () => {
      const own = makeDir("own");
      const senderRoot = resolvePolicyRoot(own)?.root ?? null;

      for (const target of [makeDir("other"), makeDir("own", "sub")]) {
        const result = decided(resolveStage1ByDirectory({ sender: sender("S", senderRoot, own), targetDirectory: target }));
        expect(result, target).toMatchObject({
          provisional: true,
          sameProject: false,
          targetProjectID: UNBOUND_PROJECT_ID,
          decision: "deny",
          nonGitTarget: true,
          nonGitTargetsEffect: "deny",
          receiverRoot: realpathSync.native(target),
        });
      }
    });

    it("a refused gate (home directory, missing path) is the fail-closed policy", () => {
      const own = makeDir("own");
      const senderRoot = resolvePolicyRoot(own)?.root ?? null;

      for (const target of [home, join(root, "missing")]) {
        const result = decided(resolveStage1ByDirectory({ sender: sender("S", senderRoot, own), targetDirectory: target }));
        expect(result, target).toMatchObject({ provisional: true, receiverRoot: null, decision: "deny", nonGitTarget: false });
      }
    });
  });

  // ------------------------------------------------------------------------
  // A provisional decision folded into Stage 2
  // ------------------------------------------------------------------------

  describe("provisional Stage 1 folded into Stage 2", () => {
    const GRANT = (nonGitTargets: Effect) => ({
      handoff: { send: { otherProjects: "allow" }, receive: { otherProjects: "allow" }, nonGitTargets },
    });

    /** Settings of the target under a given global nonGitTargets value. */
    function settingsWith(nonGitTargets: Effect, target: string) {
      writeGlobal(GRANT(nonGitTargets));
      resetSettingsCache();
      return loadSettings(target);
    }

    it.each([
      ["allow", "allow"],
      ["ask", "ask"],
    ] as const)(
      "a provisional Stage 1 %s followed by a Stage 2 deny is deny and never a binding mismatch",
      (stage1NonGit, stage1Decision) => {
        const own = makeDir("own");
        const target = makeDir("target");
        const permissive = settingsWith(stage1NonGit, target);
        const s = sender("S", own, own);

        const stage1 = decided(
          resolveStage1ByDirectory({
            sender: s,
            targetDirectory: target,
            resolveRoot: asDirectory,
            loadReceiverSettings: () => permissive,
          })
        );
        expect(stage1).toMatchObject({ provisional: true, decision: stage1Decision });

        const strict = settingsWith("deny", target);
        const stage2 = resolveStage2ByProjectId({
          sender: s,
          targetProjectID: "T",
          targetDirectory: target,
          resolveRoot: asDirectory,
          loadReceiverSettings: () => strict,
          stage1,
        });

        expect(stage2.decision).toBe("deny");
        expect(stage2.stage1Decision).toBe(stage1Decision);
        expect(stage2.bindingMismatch).toBe(false);
        expect(stage2).toMatchObject({ stage: 2, nonGitTarget: true, nonGitTargetsEffect: "deny", receiverEffect: "deny" });
      }
    );

    it("a provisional Stage 1 ask is not loosened by a Stage 2 allow (tighten-only) and is no mismatch", () => {
      const own = makeDir("own");
      const target = makeDir("target");
      const askSettings = settingsWith("ask", target);
      const s = sender("S", own, own);
      const stage1 = decided(
        resolveStage1ByDirectory({ sender: s, targetDirectory: target, resolveRoot: asDirectory, loadReceiverSettings: () => askSettings })
      );
      const allowSettings = settingsWith("allow", target);

      const stage2 = resolveStage2ByProjectId({
        sender: s,
        targetProjectID: "T",
        targetDirectory: target,
        resolveRoot: asDirectory,
        loadReceiverSettings: () => allowSettings,
        stage1,
      });

      expect(stage1.decision).toBe("ask");
      expect(stage2.decision).toBe("ask");
      expect(stage2.bindingMismatch).toBe(false);
    });

    it("control: a NON-provisional Stage 1 with another projectID does count as a mismatch", () => {
      const own = makeDir("own");
      const target = makeDir("target");
      const settings = settingsWith("allow", target);
      recordBinding(target, "P1", asDirectory);
      const s = sender("S", own, own);
      const stage1 = decided(
        resolveStage1ByDirectory({ sender: s, targetDirectory: target, resolveRoot: asDirectory, loadReceiverSettings: () => settings })
      );

      const stage2 = resolveStage2ByProjectId({
        sender: s,
        targetProjectID: "P2",
        targetDirectory: target,
        resolveRoot: asDirectory,
        loadReceiverSettings: () => settings,
        stage1,
      });

      expect(stage1.provisional).toBeUndefined();
      expect(stage2.bindingMismatch).toBe(true);
    });
  });

  // ------------------------------------------------------------------------
  // handoff.nonGitTargets in the decision
  // ------------------------------------------------------------------------

  describe("handoff.nonGitTargets in the composed decision", () => {
    const CELLS = EFFECTS.flatMap((senderCell) => EFFECTS.map((nonGit) => [senderCell, nonGit] as const));

    it.each(CELLS)(
      "other non-git project: send.otherProjects=%s x nonGitTargets=%s (receive.otherProjects allow), Stage 1 and Stage 2",
      (senderCell, nonGit) => {
        writeGlobal({ handoff: { send: { otherProjects: senderCell }, receive: { otherProjects: "allow" }, nonGitTargets: nonGit } });
        const own = makeDir("own");
        const target = makeDir("target");
        const s = sender("S", own, own);

        const stage1 = decided(resolveStage1ByDirectory({ sender: s, targetDirectory: target, resolveRoot: asDirectory }));
        const stage2 = resolveStage2ByProjectId({
          sender: s,
          targetProjectID: "T",
          targetDirectory: target,
          resolveRoot: asDirectory,
        });

        for (const result of [stage1, stage2]) {
          expect(result.sameProject).toBe(false);
          expect(result.nonGitTarget).toBe(true);
          expect(result.nonGitTargetsEffect).toBe(nonGit);
          expect(result.senderEffect).toBe(senderCell);
          expect(result.receiverEffect).toBe(nonGit);
          expect(result.decision).toBe(compose(senderCell, nonGit));
        }
        expect(stage1.provisional).toBe(true);
      }
    );

    const RECEIVE_CELLS = EFFECTS.flatMap((receive) => EFFECTS.map((nonGit) => [receive, nonGit] as const));

    it.each(RECEIVE_CELLS)(
      "receiver cell is the stricter of receive.otherProjects=%s and nonGitTargets=%s",
      (receive, nonGit) => {
        writeGlobal({ handoff: { send: { otherProjects: "allow" }, receive: { otherProjects: receive }, nonGitTargets: nonGit } });
        const own = makeDir("own");
        const target = makeDir("target");

        const result = resolveStage2ByProjectId({
          sender: sender("S", own, own),
          targetProjectID: "T",
          targetDirectory: target,
          resolveRoot: asDirectory,
        });

        expect(result.receiverEffect).toBe(stricterEffect(receive, nonGit));
        expect(result.decision).toBe(stricterEffect(receive, nonGit));
        expect(result.nonGitTargetsEffect).toBe(nonGit);
      }
    );

    describe("allowList interplay", () => {
      it.each([
        ["deny", "deny"],
        ["ask", "ask"],
        ["allow", "allow"],
      ] as const)("an allowList hit with nonGitTargets=%s gives %s", (nonGit, expected) => {
        writeGlobal({ handoff: { send: { otherProjects: "allow" }, receive: { allowList: ["S"] }, nonGitTargets: nonGit } });
        const own = makeDir("own");
        const target = makeDir("target");

        const result = resolveStage2ByProjectId({
          sender: sender("S", own, own),
          targetProjectID: "T",
          targetDirectory: target,
          resolveRoot: asDirectory,
        });

        expect(result).toMatchObject({ allowListHit: true, nonGitTarget: true, receiverEffect: expected, decision: expected });
      });

      it("an allowList hit + nonGitTargets deny is deny at Stage 1 too (nothing is created)", () => {
        writeGlobal({ handoff: { send: { otherProjects: "allow" }, receive: { allowList: ["S"] }, nonGitTargets: "deny" } });
        const own = makeDir("own");
        const target = makeDir("target");

        const result = decided(
          resolveStage1ByDirectory({ sender: sender("S", own, own), targetDirectory: target, resolveRoot: asDirectory })
        );

        expect(result).toMatchObject({ provisional: true, allowListHit: true, decision: "deny", receiverEffect: "deny" });
      });

      // A4: was "a project ask pin ... beats the allowList". The pin is gone;
      // the receiving project's `policies` floor (always wins) does the same job.
      it("a project policies ask floor on the target still beats the allowList when nonGitTargets is allow", () => {
        writeGlobal({
          handoff: { send: { otherProjects: "allow" }, receive: { otherProjects: "allow", allowList: ["S"] }, nonGitTargets: "allow" },
        });
        const own = makeDir("own");
        const target = makeDir("target");
        writeProject(target, { policies: { handoff: { receive: { otherProjects: "ask" } } } });

        const result = resolveStage2ByProjectId({
          sender: sender("S", own, own),
          targetProjectID: "T",
          targetDirectory: target,
          resolveRoot: asDirectory,
        });

        expect(result).toMatchObject({
          allowListHit: true,
          allowListBlockedByPin: true,
          nonGitTarget: true,
          receiverEffect: "ask",
          decision: "ask",
        });
      });
    });

    // A4: the order of the receiver steps is blockList -> cell / allowList ->
    // policies floor -> nonGitTargets (assumption 11); nonGitTargets stays last
    // and only ever tightens what the earlier steps produced.
    describe("nonGitTargets is applied last (after blockList, allowList and the policies floor)", () => {
      const POLICY_FLOORS: Array<Effect | null> = [null, "allow", "ask", "deny"];
      const MATRIX = POLICY_FLOORS.flatMap((floor) => EFFECTS.map((nonGit) => [floor, nonGit] as const));

      it.each(MATRIX)("allowList hit x policies floor %s x nonGitTargets %s = stricter of the allowList-then-floor result and nonGitTargets", (floor, nonGit) => {
        writeGlobalFull({
          permissions: { handoff: { send: { otherProjects: "allow" }, receive: { allowList: ["S"] } } },
          handoff: { nonGitTargets: nonGit },
          ...(floor === null ? {} : { policies: { handoff: { receive: { otherProjects: floor } } } }),
        });
        const own = makeDir("own");
        const target = makeDir("target");
        const expected = stricterEffect(stricterEffect("allow", floor ?? "allow"), nonGit);

        for (const result of [
          resolveStage2ByProjectId({ sender: sender("S", own, own), targetProjectID: "T", targetDirectory: target, resolveRoot: asDirectory }),
          decided(resolveStage1ByDirectory({ sender: sender("S", own, own), targetDirectory: target, resolveRoot: asDirectory })),
        ]) {
          expect(result).toMatchObject({
            allowListHit: true,
            policyEffect: floor,
            nonGitTarget: true,
            nonGitTargetsEffect: nonGit,
            receiverEffect: expected,
            decision: expected,
          });
        }
      });

      it("a blockList hit is deny whatever nonGitTargets says (still reported as a non-git target)", () => {
        writeGlobalFull({
          permissions: { handoff: { send: { otherProjects: "allow" }, receive: { otherProjects: "allow", allowList: ["S"] } } },
          handoff: { nonGitTargets: "allow" },
          policies: { handoff: { receive: { blockList: ["S"] } } },
        });
        const own = makeDir("own");
        const target = makeDir("target");

        const result = resolveStage2ByProjectId({
          sender: sender("S", own, own),
          targetProjectID: "T",
          targetDirectory: target,
          resolveRoot: asDirectory,
        });

        expect(result).toMatchObject({
          blockListHit: true,
          allowListHit: false,
          nonGitTarget: true,
          nonGitTargetsEffect: "allow",
          receiverEffect: "deny",
          decision: "deny",
        });
      });

      it("a blockList hit inside the sender's own non-git directory is deny too (same project, nonGitTargets not applied)", () => {
        writeGlobalFull({
          permissions: { handoff: { send: { sameProject: "allow" }, receive: { sameProject: "allow" } } },
          policies: { handoff: { receive: { blockList: ["S"] } } },
        });
        const dir = makeDir("own");

        const result = resolveStage2ByProjectId({
          sender: sender("S", dir, dir),
          targetProjectID: "S",
          targetDirectory: dir,
          resolveRoot: asDirectory,
        });

        expect(result).toMatchObject({ sameProject: true, blockListHit: true, nonGitTarget: false, decision: "deny" });
      });

      it("an ADMIN policies floor beats a global nonGitTargets allow and a project self-grant", () => {
        writeAdmin({ policies: { handoff: { receive: { otherProjects: "deny" } } } });
        writeGlobal({ handoff: { send: { otherProjects: "allow" }, nonGitTargets: "allow" } });
        const own = makeDir("own");
        const target = makeDir("target");
        writeProject(target, { permissions: { handoff: { receive: { otherProjects: "allow", allowList: ["S"] } } } });

        const result = resolveStage2ByProjectId({
          sender: sender("S", own, own),
          targetProjectID: "T",
          targetDirectory: target,
          resolveRoot: asDirectory,
        });

        expect(result).toMatchObject({ allowListHit: true, policyEffect: "deny", nonGitTargetsEffect: "allow", decision: "deny" });
      });

      it("a project self-grant (permissions allowList) cannot lift the default nonGitTargets deny", () => {
        writeGlobal({ handoff: { send: { otherProjects: "allow" } } });
        const own = makeDir("own");
        const target = makeDir("target");
        writeProject(target, { permissions: { handoff: { receive: { otherProjects: "allow", allowList: ["S"] } } } });

        const result = resolveStage2ByProjectId({
          sender: sender("S", own, own),
          targetProjectID: "T",
          targetDirectory: target,
          resolveRoot: asDirectory,
        });

        expect(result).toMatchObject({ allowListHit: true, receiverEffect: "deny", nonGitTargetsEffect: "deny", decision: "deny" });
      });

      it("the fail-closed path (unresolvable root) with a global policies floor and an allowList hit is deny, not a non-git target", () => {
        writeGlobalFull({
          permissions: { handoff: { send: { otherProjects: "allow" }, receive: { otherProjects: "allow", allowList: ["S"] } } },
          policies: { handoff: { receive: { otherProjects: "ask" } } },
        });
        const own = makeDir("own");

        const result = resolveStage2ByProjectId({
          sender: sender("S", own, own),
          targetProjectID: "T",
          targetDirectory: makeDir("target"),
          resolveRoot: () => null,
        });

        expect(result).toMatchObject({ receiverRoot: null, allowListIgnoredNoRoot: true, nonGitTarget: false, receiverEffect: "deny", decision: "deny" });
      });
    });

    describe("not applied outside another non-git project", () => {
      it("same project (equal ids and equal roots): nonGitTargets deny is ignored, effect reported as null", () => {
        writeGlobal({ handoff: { nonGitTargets: "deny" } });
        const dir = makeDir("own");

        const result = resolveStage2ByProjectId({
          sender: sender("S", dir, dir),
          targetProjectID: "S",
          targetDirectory: dir,
          resolveRoot: asDirectory,
        });

        expect(result).toMatchObject({ sameProject: true, nonGitTarget: false, nonGitTargetsEffect: null, decision: "allow" });
      });

      it("another project whose root is a git root: nonGitTargets deny is ignored", () => {
        writeGlobal({
          handoff: { send: { otherProjects: "allow" }, receive: { otherProjects: "allow" }, nonGitTargets: "deny" },
        });
        const own = makeDir("own");
        const target = makeDir("target");

        const result = resolveStage2ByProjectId({
          sender: sender("S", own, own),
          targetProjectID: "T",
          targetDirectory: target,
          resolveRoot: asGit,
        });

        expect(result).toMatchObject({ sameProject: false, nonGitTarget: false, nonGitTargetsEffect: null, decision: "allow" });
      });

      it("equal ids but different non-git roots is another project, so nonGitTargets applies", () => {
        const a = makeDir("a");
        const b = makeDir("b");

        const result = resolveStage2ByProjectId({
          sender: sender("S", a, a),
          targetProjectID: "S",
          targetDirectory: b,
          resolveRoot: asDirectory,
        });

        expect(result).toMatchObject({ sameProject: false, nonGitTarget: true, nonGitTargetsEffect: "deny", decision: "deny" });
      });
    });

    describe("the value comes from the TARGET root's settings", () => {
      it("a project tier on the target may tighten the global nonGitTargets", () => {
        writeGlobal({ handoff: { send: { otherProjects: "allow" }, receive: { otherProjects: "allow" }, nonGitTargets: "allow" } });
        const own = makeDir("own");
        const target = makeDir("target");
        writeProject(target, { handoff: { nonGitTargets: "deny" } });

        const result = resolveStage2ByProjectId({
          sender: sender("S", own, own),
          targetProjectID: "T",
          targetDirectory: target,
          resolveRoot: asDirectory,
        });

        expect(result).toMatchObject({ nonGitTargetsEffect: "deny", decision: "deny" });
      });

      it("a project tier on the target cannot loosen it (ignored grant recorded)", () => {
        writeGlobal({ handoff: { send: { otherProjects: "allow" }, receive: { otherProjects: "allow" }, nonGitTargets: "ask" } });
        const own = makeDir("own");
        const target = makeDir("target");
        writeProject(target, { handoff: { nonGitTargets: "allow" } });

        const result = resolveStage2ByProjectId({
          sender: sender("S", own, own),
          targetProjectID: "T",
          targetDirectory: target,
          resolveRoot: asDirectory,
        });

        expect(result).toMatchObject({ nonGitTargetsEffect: "ask", decision: "ask" });
        expect(getHandoffProvenance(loadSettings(target)).ignoredGrants.map((grant) => grant.key)).toEqual([
          "handoff.nonGitTargets",
        ]);
      });

      it("the sender's own project tier does not decide the receiver's nonGitTargets", () => {
        writeGlobal({ handoff: { send: { otherProjects: "allow" }, receive: { otherProjects: "allow" }, nonGitTargets: "allow" } });
        const own = makeDir("own");
        const target = makeDir("target");
        writeProject(own, { handoff: { nonGitTargets: "deny" } });

        const result = resolveStage2ByProjectId({
          sender: sender("S", own, own),
          targetProjectID: "T",
          targetDirectory: target,
          resolveRoot: asDirectory,
        });

        expect(result).toMatchObject({ nonGitTargetsEffect: "allow", decision: "allow" });
      });

      it("a hand-built receiver settings object without the key falls back to the code default (deny)", () => {
        const own = makeDir("own");
        const target = makeDir("target");
        const withoutKey = {
          ...loadSettings(target),
          handoff: {
            maxHops: 3,
            askTimeoutMs: 1000,
            send: { sameProject: "allow", otherProjects: "allow" },
            receive: { sameProject: "allow", otherProjects: "allow", allowList: [] },
          },
        } as unknown as SessionManagerSettings;

        const result = resolveStage2ByProjectId({
          sender: { projectID: "S", root: own, settings: withoutKey },
          targetProjectID: "T",
          targetDirectory: target,
          resolveRoot: asDirectory,
          loadReceiverSettings: () => withoutKey,
        });

        expect(result).toMatchObject({ nonGitTarget: true, nonGitTargetsEffect: "deny", decision: "deny" });
      });
    });
  });

  // ------------------------------------------------------------------------
  // A binding whose recorded kind no longer matches the directory
  // ------------------------------------------------------------------------

  describe("binding with a stale root kind", () => {
    const GRANT_OTHER = { handoff: { send: { otherProjects: "allow" }, receive: { otherProjects: "allow" }, nonGitTargets: "deny" } };

    it("a binding recorded as a non-git directory that is now a git root: Stage 1 stays conservative, Stage 2 cannot loosen it", () => {
      writeGlobal(GRANT_OTHER);
      const own = makeDir("own");
      const target = makeDir("target");
      recordBinding(target, "P", asDirectory);
      const s = sender("S", own, own);

      const stage1 = decided(resolveStage1ByDirectory({ sender: s, targetDirectory: target, resolveRoot: asGit }));
      expect(stage1).toMatchObject({ targetProjectID: "P", nonGitTarget: true, decision: "deny" });
      expect(stage1.provisional).toBeUndefined();

      const alone = resolveStage2ByProjectId({ sender: s, targetProjectID: "P", targetDirectory: target, resolveRoot: asGit });
      expect(alone).toMatchObject({ nonGitTarget: false, decision: "allow" });

      const stage2 = resolveStage2ByProjectId({
        sender: s,
        targetProjectID: "P",
        targetDirectory: target,
        resolveRoot: asGit,
        stage1,
      });
      expect(stage2.decision).toBe("deny");
      expect(stage2.stage1Decision).toBe("deny");
      expect(stage2.bindingMismatch).toBe(false);
    });

    it("a binding recorded as a git root whose directory is now non-git: Stage 2 (authoritative) tightens", () => {
      writeGlobal(GRANT_OTHER);
      const own = makeDir("own");
      const target = makeDir("target");
      recordBinding(target, "P", asGit);
      const s = sender("S", own, own);

      const stage1 = decided(resolveStage1ByDirectory({ sender: s, targetDirectory: target, resolveRoot: asDirectory }));
      expect(stage1).toMatchObject({ targetProjectID: "P", nonGitTarget: false, decision: "allow" });

      const stage2 = resolveStage2ByProjectId({
        sender: s,
        targetProjectID: "P",
        targetDirectory: target,
        resolveRoot: asDirectory,
        stage1,
      });
      expect(stage2).toMatchObject({ nonGitTarget: true, nonGitTargetsEffect: "deny", decision: "deny", stage1Decision: "allow" });
      expect(stage2.bindingMismatch).toBe(false);
    });

    it("lookupBinding exposes only projectID and root (the kind is internal)", () => {
      const target = makeDir("target");
      recordBinding(target, "P", asDirectory);

      expect(lookupBinding(target, asDirectory)).toEqual({ projectID: "P", root: target });
    });
  });
});
