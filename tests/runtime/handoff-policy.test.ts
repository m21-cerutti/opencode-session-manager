/**
 * Epic K / K5: receiver-side handoff/notify policy (`src/runtime/handoff-policy.ts`).
 *
 * Written from the behaviour spec (compose, binding cache, two resolver
 * stages, same-project rule, receive order blockList -> allowList -> policies
 * floor, ping-pong, fail-closed no-root path, root rule + git-discovery
 * pre-flight), independent of the code author.
 *
 * A4 (Epic A, PLAN_project_receive_grants.md): the project "pin" is gone. A
 * receive cell is a `permissions` value (project beats global), an allowList
 * hit lifts it for the listed sender, a `policies` floor (project, global or
 * admin) always wins, a blockList hit is an absolute deny.
 *
 * Isolation: HOME/USERPROFILE point at a throwaway home so the real global
 * `~/.config/opencode/opencode.jsonc` is never read; the admin tier is off
 * (`setAdminConfigDirForTests(null)`) unless a test injects a temp directory,
 * so the real `%ProgramData%\opencode` is never read. Most resolver cases
 * inject an identity `resolveRoot` (directory = project root) so no git
 * process is needed; the root-rule and pre-flight cases use real temp
 * repositories. `node:child_process` is wrapped (pass-through) to prove git is
 * never started for a hostile directory string.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const gitSpy = vi.hoisted(() => ({ calls: [] as Array<{ file: unknown; args: unknown }> }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: ((file: unknown, args: unknown, options: unknown) => {
      gitSpy.calls.push({ file, args });
      return (actual.execFileSync as (...a: unknown[]) => unknown)(file, args, options);
    }) as typeof actual.execFileSync,
  };
});

import {
  bindingKey,
  compose,
  gitDiscoveryPreflight,
  lookupBinding,
  promptDigest,
  recordBinding,
  resetBindingCache,
  resolveProjectRoot,
  resolveStage1ByDirectory,
  resolveStage2ByProjectId,
  type Effect,
  type PolicyDecision,
  type PolicySender,
  type RootResolver,
  type Stage1Result,
} from "../../src/runtime/handoff-policy";
import { resetLogger } from "../../src/runtime/logger";
import { CAN_CREATE_JUNCTION } from "../link-support";
import {
  canonicalPath,
  isSafeLocalAbsolutePath,
  loadSettings,
  resetSettingsCache,
  setAdminConfigDirForTests,
} from "../../src/runtime/settings";

const EFFECTS: Effect[] = ["allow", "ask", "deny"];

/** Narrow a Stage 1 result to a decision (`resolveStage1ByDirectory` never defers any more). */
function decided(result: Stage1Result): PolicyDecision {
  if (result.decision === "defer") {
    throw new Error("unexpected Stage 1 defer");
  }
  return result;
}

/** `true` when a `git` binary is callable. */
function hasGit(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore", timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}
const GIT_AVAILABLE = hasGit();

/** Identity root rule: the directory IS the project root (no git needed). */
const identity: RootResolver = (directory) => directory;

function git(cwd: string, ...args: string[]): void {
  execFileSync(
    "git",
    [
      "-c",
      "user.name=session-manager-test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "init.defaultBranch=main",
      ...args,
    ],
    { cwd, stdio: "ignore", timeout: 30_000, windowsHide: true }
  );
}

describe("handoff-policy", () => {
  const homeBackup = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  let root: string;
  let home: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "sm-hp-")));
    home = join(root, "home");
    mkdirSync(home, { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    // No admin tier unless a test injects one: the real %ProgramData%\opencode must never be read.
    setAdminConfigDirForTests(null);
    resetSettingsCache();
    resetBindingCache();
    gitSpy.calls.length = 0;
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
   * Global `permissions` section (A4: the tests used flat keys, which are
   * deprecated and add a warning per file; a global flat key means the same
   * as the `permissions` section). `options` is the content of `permissions`.
   */
  function writeGlobal(options: unknown): void {
    writeGlobalFull({ permissions: options });
  }

  /** Global file with the full plugin options (`permissions` and / or `policies`). */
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

  function makeDir(name: string): string {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Real repository with one commit (needed for `git worktree add`). */
  function makeRepo(name: string): string {
    const dir = makeDir(name);
    git(dir, "init", "--quiet");
    git(dir, "commit", "--allow-empty", "--quiet", "-m", "initial");
    return dir;
  }

  /** Junction `path` -> `target`. The tests using it are `it.skipIf(!CAN_CREATE_JUNCTION)`. */
  function junction(target: string, path: string): void {
    symlinkSync(target, path, "junction");
  }

  function sender(projectID: string, rootDir: string | null, settingsDir: string): PolicySender {
    return { projectID, root: rootDir, settings: loadSettings(settingsDir) };
  }

  function worktreeCalls(): unknown[] {
    return gitSpy.calls.filter((call) => Array.isArray(call.args) && (call.args as string[]).includes("worktree"));
  }

  // -------------------------------------------------------------------- compose

  describe("compose (pure)", () => {
    // [sender, receiver, expected]: deny wins, else ask if either asks, else allow.
    const MATRIX: Array<[Effect, Effect, Effect]> = [
      ["allow", "allow", "allow"],
      ["allow", "ask", "ask"],
      ["allow", "deny", "deny"],
      ["ask", "allow", "ask"],
      ["ask", "ask", "ask"],
      ["ask", "deny", "deny"],
      ["deny", "allow", "deny"],
      ["deny", "ask", "deny"],
      ["deny", "deny", "deny"],
    ];

    it.each(MATRIX)("compose(%s, %s) = %s", (a, b, expected) => {
      expect(compose(a, b)).toBe(expected);
    });

    it("covers every one of the 9 cells", () => {
      const seen = new Set(MATRIX.map(([a, b]) => `${a}/${b}`));
      for (const a of EFFECTS) for (const b of EFFECTS) expect(seen.has(`${a}/${b}`)).toBe(true);
      expect(seen.size).toBe(9);
    });

    it("is commutative", () => {
      for (const a of EFFECTS) for (const b of EFFECTS) expect(compose(a, b)).toBe(compose(b, a));
    });
  });

  describe("promptDigest", () => {
    it("is the sha256 hex of the UTF-8 text", () => {
      expect(promptDigest("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
      const text = "héllo wörld ✓ \n\ttabs";
      expect(promptDigest(text)).toBe(createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex"));
    });

    it("is stable, 64 hex chars, and differs for different text", () => {
      expect(promptDigest("x")).toBe(promptDigest("x"));
      expect(promptDigest("x")).toMatch(/^[0-9a-f]{64}$/);
      expect(promptDigest("x")).not.toBe(promptDigest("y"));
      expect(promptDigest("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    });
  });

  // ----------------------------------------------------------- binding cache + stage 1

  describe("binding cache and Stage 1", () => {
    it("decides provisionally (other project by root, default receive deny) for a directory without a host-recorded binding", () => {
      const senderDir = makeDir("sender");
      const target = makeDir("target");
      const result = resolveStage1ByDirectory({
        sender: sender("S", senderDir, senderDir),
        targetDirectory: target,
        resolveRoot: identity,
      });

      expect(result).toMatchObject({ decision: "deny", stage: 1, provisional: true, sameProject: false });
      expect(lookupBinding(target, identity)).toBeUndefined();
    });

    it("decides for a recorded binding (other project, default receive deny)", () => {
      const senderDir = makeDir("sender");
      const target = makeDir("target");
      recordBinding(target, "P", identity);

      expect(lookupBinding(target, identity)).toEqual({ projectID: "P", root: target });
      const result = resolveStage1ByDirectory({
        sender: sender("S", senderDir, senderDir),
        targetDirectory: target,
        resolveRoot: identity,
      });

      expect(result).toMatchObject({
        decision: "deny",
        stage: 1,
        sameProject: false,
        // A4: the default send.otherProjects is deny now (BREAKING, was ask).
        senderEffect: "deny",
        receiverEffect: "deny",
        targetProjectID: "P",
        receiverRoot: target,
      });
    });

    it("decides allow for a recorded same-project binding with the same root", () => {
      const dir = makeDir("both");
      recordBinding(dir, "S", identity);
      const result = resolveStage1ByDirectory({
        sender: sender("S", dir, dir),
        targetDirectory: dir,
        resolveRoot: identity,
      });

      expect(result).toMatchObject({ decision: "allow", sameProject: true, senderEffect: "allow", receiverEffect: "allow" });
    });

    it("resetBindingCache forgets every binding (Stage 1 is provisional again)", () => {
      const senderDir = makeDir("sender");
      const target = makeDir("target");
      recordBinding(target, "P", identity);
      resetBindingCache();

      expect(lookupBinding(target, identity)).toBeUndefined();
      const result = resolveStage1ByDirectory({
        sender: sender("S", senderDir, senderDir),
        targetDirectory: target,
        resolveRoot: identity,
      });
      expect(result.decision !== "defer" && result.provisional).toBe(true);
    });

    it("does not bind a directory whose root is unresolvable", () => {
      const target = makeDir("target");
      recordBinding(target, "P", () => null);

      expect(bindingKey(target, () => null)).toBeNull();
      expect(lookupBinding(target, identity)).toBeUndefined();
      expect(lookupBinding(target, () => null)).toBeUndefined();
    });

    it("does not bind an empty projectID", () => {
      const target = makeDir("target");
      recordBinding(target, "", identity);

      expect(lookupBinding(target, identity)).toBeUndefined();
    });

    it("lets a later host value for the same directory replace the earlier one", () => {
      const target = makeDir("target");
      recordBinding(target, "P1", identity);
      recordBinding(target, "P2", identity);

      expect(lookupBinding(target, identity)?.projectID).toBe("P2");
    });

    it("keys the cache by project root: a nested directory shares its root's binding", () => {
      const repoDir = makeDir("repo");
      const nested = join(repoDir, "a", "b");
      mkdirSync(nested, { recursive: true });
      const toRoot: RootResolver = (directory) => (directory.startsWith(repoDir) ? repoDir : null);
      recordBinding(nested, "P", toRoot);

      expect(lookupBinding(repoDir, toRoot)).toEqual({ projectID: "P", root: repoDir });
      expect(lookupBinding(join(repoDir, "a"), toRoot)?.projectID).toBe("P");
    });

    it.skipIf(process.platform !== "win32")("treats the key case-insensitively on Windows", () => {
      const target = makeDir("CaseTarget");
      recordBinding(target, "P", identity);

      expect(lookupBinding(target.toUpperCase(), (directory) => directory)?.projectID).toBe("P");
    });
  });

  // ------------------------------------------------------------- stage 2 + matrix

  describe("Stage 2 decision matrix", () => {
    const CELLS = EFFECTS.flatMap((s) => EFFECTS.map((r) => [s, r] as const));

    it.each(CELLS)("same project: send.sameProject=%s x receive.sameProject=%s", (s, r) => {
      writeGlobal({ handoff: { send: { sameProject: s }, receive: { sameProject: r } } });
      const dir = makeDir("both");
      const result = resolveStage2ByProjectId({
        sender: sender("S", dir, dir),
        targetProjectID: "S",
        targetDirectory: dir,
        resolveRoot: identity,
      });

      expect(result.sameProject).toBe(true);
      expect(result.senderEffect).toBe(s);
      expect(result.receiverEffect).toBe(r);
      expect(result.decision).toBe(compose(s, r));
    });

    it.each(CELLS)("other project: send.otherProjects=%s x receive.otherProjects=%s", (s, r) => {
      writeGlobal({ handoff: { send: { otherProjects: s }, receive: { otherProjects: r } } });
      const senderDir = makeDir("sender");
      const target = makeDir("target");
      const result = resolveStage2ByProjectId({
        sender: sender("S", senderDir, senderDir),
        targetProjectID: "T",
        targetDirectory: target,
        resolveRoot: identity,
      });

      expect(result.sameProject).toBe(false);
      expect(result.stage).toBe(2);
      expect(result.senderEffect).toBe(s);
      expect(result.receiverEffect).toBe(r);
      expect(result.decision).toBe(compose(s, r));
    });

    it("reads the receiver cell from the TARGET project root, not the sender's", () => {
      const senderDir = makeDir("sender");
      const target = makeDir("target");
      writeGlobal({ handoff: { receive: { otherProjects: "allow" }, send: { otherProjects: "allow" } } });
      // A4: written as a project `permissions` value (project beats global);
      // a flat project key would be a tighten-only policy with a deprecation warning.
      writeProject(target, { permissions: { handoff: { receive: { otherProjects: "deny" } } } });

      const result = resolveStage2ByProjectId({
        sender: sender("S", senderDir, senderDir),
        targetProjectID: "T",
        targetDirectory: target,
        resolveRoot: identity,
      });

      expect(result.receiverRoot).toBe(target);
      expect(result.receiverEffect).toBe("deny");
      expect(result.decision).toBe("deny");
    });
  });

  describe("Stage 1 + Stage 2 (tighten-only)", () => {
    it("a Stage 1 deny can never become allow at Stage 2, and the id mismatch is flagged", () => {
      const dir = makeDir("both");
      // Binding says the directory is project P1; the sender is project S: other project, deny.
      recordBinding(dir, "P1", identity);
      const s = sender("S", dir, dir);
      const stage1 = resolveStage1ByDirectory({ sender: s, targetDirectory: dir, resolveRoot: identity });
      expect(stage1.decision).toBe("deny");

      // The host then reports the SAME project as the sender and the same root: Stage 2 alone says allow.
      const alone = resolveStage2ByProjectId({ sender: s, targetProjectID: "S", targetDirectory: dir, resolveRoot: identity });
      expect(alone.decision).toBe("allow");

      const stage2 = resolveStage2ByProjectId({
        sender: s,
        targetProjectID: "S",
        targetDirectory: dir,
        resolveRoot: identity,
        stage1,
      });
      expect(stage2.decision).toBe("deny");
      expect(stage2.stage1Decision).toBe("deny");
      expect(stage2.bindingMismatch).toBe(true);
      expect(stage2.stage).toBe(2);
    });

    it("keeps the stricter decision when Stage 1 asked and Stage 2 would allow", () => {
      writeGlobal({ handoff: { send: { sameProject: "allow", otherProjects: "ask" }, receive: { otherProjects: "allow" } } });
      const dir = makeDir("both");
      recordBinding(dir, "P1", identity);
      const s = sender("S", dir, dir);
      const stage1 = resolveStage1ByDirectory({ sender: s, targetDirectory: dir, resolveRoot: identity });
      expect(stage1.decision).toBe("ask");
      const stage2 = resolveStage2ByProjectId({ sender: s, targetProjectID: "S", targetDirectory: dir, resolveRoot: identity, stage1 });

      expect(stage2.decision).toBe("ask");
      expect(stage2.bindingMismatch).toBe(true);
    });

    it("no mismatch when Stage 1 and Stage 2 agree on the project id", () => {
      const senderDir = makeDir("sender");
      const target = makeDir("target");
      recordBinding(target, "P", identity);
      const s = sender("S", senderDir, senderDir);
      const stage1 = resolveStage1ByDirectory({ sender: s, targetDirectory: target, resolveRoot: identity });
      const stage2 = resolveStage2ByProjectId({ sender: s, targetProjectID: "P", targetDirectory: target, resolveRoot: identity, stage1 });

      expect(stage2.bindingMismatch).toBe(false);
      expect(stage2.stage1Decision).toBe("deny");
      expect(stage2.decision).toBe("deny");
    });

    it("a provisional Stage 1 allow does not loosen Stage 2 and is not a mismatch", () => {
      writeGlobal({ handoff: { send: { otherProjects: "allow" }, receive: { otherProjects: "allow" } } });
      const senderDir = makeDir("sender");
      const target = makeDir("target");
      const s = sender("S", senderDir, senderDir);
      const stage1 = resolveStage1ByDirectory({ sender: s, targetDirectory: target, resolveRoot: identity });
      expect(stage1).toMatchObject({ decision: "allow", provisional: true });

      const stage2 = resolveStage2ByProjectId({ sender: s, targetProjectID: "T", targetDirectory: target, resolveRoot: identity, stage1 });
      expect(stage2.stage1Decision).toBe("allow");
      expect(stage2.bindingMismatch).toBe(false);
      expect(stage2.decision).toBe("allow");
    });

    it("without a Stage 1 result stage1Decision is null", () => {
      const senderDir = makeDir("sender");
      const target = makeDir("target");
      const stage2 = resolveStage2ByProjectId({
        sender: sender("S", senderDir, senderDir),
        targetProjectID: "T",
        targetDirectory: target,
        resolveRoot: identity,
      });

      expect(stage2.stage1Decision).toBeNull();
      expect(stage2.bindingMismatch).toBe(false);
    });
  });

  // ------------------------------------------------------------ fail-closed (no root)

  describe("fail-closed receiver policy (no resolvable root)", () => {
    it("denies when the root is unresolvable, whatever the global receive cells say", () => {
      writeGlobal({
        handoff: {
          send: { sameProject: "allow", otherProjects: "allow" },
          receive: { sameProject: "deny", otherProjects: "allow" },
        },
      });
      const dir = makeDir("both");
      const result = resolveStage2ByProjectId({
        sender: sender("S", dir, dir),
        targetProjectID: "S",
        targetDirectory: dir,
        resolveRoot: () => null,
      });

      expect(result).toMatchObject({ decision: "deny", receiverRoot: null, sameProject: false, receiverEffect: "deny" });
    });

    it("is never looser than the code default even when the global cell is allow or ask", () => {
      for (const cell of ["allow", "ask"] as const) {
        const result = resolveStage2ByProjectId({
          sender: sender("S", makeDir(`s-${cell}`), makeDir(`s2-${cell}`)),
          targetProjectID: "T",
          targetDirectory: makeDir(`t-${cell}`),
          resolveRoot: () => null,
          loadGlobalHandoffSettings: () => ({
            maxHops: 3,
            askTimeoutMs: 300000,
            send: { sameProject: "allow", otherProjects: "allow" },
            receive: { sameProject: cell, otherProjects: cell, allowList: [], blockList: [] },
            nonGitTargets: "deny",
          }),
        });
        expect(result.receiverEffect).toBe("deny");
        expect(result.decision).toBe("deny");
      }
    });

    it("ignores the allowList without a root and reports allowListIgnoredNoRoot", () => {
      writeGlobal({
        handoff: { send: { otherProjects: "allow" }, receive: { otherProjects: "allow", allowList: ["X"] } },
      });
      const senderDir = makeDir("sender");
      const result = resolveStage2ByProjectId({
        sender: sender("X", senderDir, senderDir),
        targetProjectID: "Y",
        targetDirectory: makeDir("target"),
        resolveRoot: () => null,
      });

      expect(result).toMatchObject({
        allowListHit: true,
        allowListIgnoredNoRoot: true,
        allowListBlockedByPin: false,
        receiverRoot: null,
        receiverEffect: "deny",
        decision: "deny",
      });
    });

    it("falls back to code defaults when the global loader throws", () => {
      const senderDir = makeDir("sender");
      const result = resolveStage2ByProjectId({
        sender: sender("X", senderDir, senderDir),
        targetProjectID: "Y",
        targetDirectory: makeDir("target"),
        resolveRoot: () => null,
        loadGlobalHandoffSettings: () => {
          throw new Error("boom");
        },
      });

      expect(result.receiverEffect).toBe("deny");
      expect(result.decision).toBe("deny");
      expect(result.allowListHit).toBe(false);
    });

    it("fails closed (receiverRoot null) when loading the receiver settings throws", () => {
      const senderDir = makeDir("sender");
      const target = makeDir("target");
      const result = resolveStage2ByProjectId({
        sender: sender("X", senderDir, senderDir),
        targetProjectID: "Y",
        targetDirectory: target,
        resolveRoot: identity,
        loadReceiverSettings: () => {
          throw new Error("unreadable");
        },
      });

      expect(result.receiverRoot).toBeNull();
      expect(result.decision).toBe("deny");
    });
  });

  // A4 (assumption 12): the unresolvable-root path keeps working with the
  // permissions / policies model: stricter of the code default and the
  // effective admin + global cell, the blockList still applies, and an
  // allowList hit never substitutes allow without a root.
  describe("fail-closed receiver policy: policies, blockList, no allowList substitution (assumption 12)", () => {
    const GRANTS = { handoff: { send: { otherProjects: "allow" }, receive: { otherProjects: "allow", allowList: ["X"] } } };

    function runNoRoot() {
      const senderDir = makeDir("sender");
      return resolveStage2ByProjectId({
        sender: sender("X", senderDir, senderDir),
        targetProjectID: "Y",
        targetDirectory: makeDir("target"),
        resolveRoot: () => null,
      });
    }

    function runWithRoot() {
      const senderDir = makeDir("sender");
      return resolveStage2ByProjectId({
        sender: sender("X", senderDir, senderDir),
        targetProjectID: "Y",
        targetDirectory: makeDir("target"),
        resolveRoot: identity,
      });
    }

    it.each(["ask", "deny"] as const)("a global policies floor of %s plus an allowList hit: no root gives deny, never allow or ask", (floor) => {
      writeGlobalFull({ permissions: GRANTS, policies: { handoff: { receive: { otherProjects: floor } } } });

      expect(runNoRoot()).toMatchObject({
        receiverRoot: null,
        allowListHit: true,
        allowListIgnoredNoRoot: true,
        allowListBlockedByPin: false,
        receiverEffect: "deny",
        decision: "deny",
      });
      // Control: with a resolved root the same config yields the floor itself, so the no-root path is the stricter one.
      expect(runWithRoot().decision).toBe(floor);
    });

    it("an ADMIN policies floor plus a global allowList hit: no root gives deny", () => {
      writeAdmin({ policies: { handoff: { receive: { otherProjects: "ask" } } } });
      writeGlobal(GRANTS);

      expect(runNoRoot()).toMatchObject({ receiverRoot: null, allowListIgnoredNoRoot: true, receiverEffect: "deny", decision: "deny" });
      expect(runWithRoot().decision).toBe("ask");
    });

    it("no allowList substitution: the sender is in the allowList of every tier and permissions allow, still deny without a root", () => {
      writeAdmin({ permissions: { handoff: { receive: { otherProjects: "allow", allowList: ["X"] } } } });
      writeGlobal(GRANTS);

      const result = runNoRoot();

      expect(result).toMatchObject({ allowListHit: true, allowListIgnoredNoRoot: true, receiverEffect: "deny", decision: "deny" });
      expect(runWithRoot().decision).toBe("allow");
    });

    it("the blockList still applies without a root (blockListHit, allowList not consulted)", () => {
      writeGlobalFull({ permissions: GRANTS, policies: { handoff: { receive: { blockList: ["X"] } } } });

      expect(runNoRoot()).toMatchObject({
        receiverRoot: null,
        blockListHit: true,
        allowListHit: false,
        allowListIgnoredNoRoot: false,
        receiverEffect: "deny",
        decision: "deny",
      });
    });

    it("an admin blockList applies without a root and through an injected non-project settings loader", () => {
      const senderDir = makeDir("sender");
      const result = resolveStage2ByProjectId({
        sender: sender("X", senderDir, senderDir),
        targetProjectID: "Y",
        targetDirectory: makeDir("target"),
        resolveRoot: () => null,
        loadGlobalHandoffSettings: () => ({
          maxHops: 3,
          askTimeoutMs: 300000,
          send: { sameProject: "allow", otherProjects: "allow" },
          receive: { sameProject: "allow", otherProjects: "allow", allowList: ["X"], blockList: ["X"] },
          nonGitTargets: "deny",
        }),
      });

      expect(result).toMatchObject({ blockListHit: true, decision: "deny", receiverRoot: null });
    });

    it("Stage 1 (provisional) without a resolvable root: blockList hit and no allowList substitution", () => {
      writeGlobalFull({ permissions: GRANTS, policies: { handoff: { receive: { blockList: ["X"] } } } });
      const senderDir = makeDir("sender");

      const result = decided(
        resolveStage1ByDirectory({
          sender: sender("X", senderDir, senderDir),
          targetDirectory: makeDir("target"),
          resolveRoot: () => null,
        })
      );

      expect(result).toMatchObject({ provisional: true, receiverRoot: null, blockListHit: true, decision: "deny" });
    });

    it("a self-granting project file cannot help without a root: its allowList is never read", () => {
      writeGlobal({ handoff: { send: { otherProjects: "allow" } } });
      writeProject(makeDir("target"), { permissions: { handoff: { receive: { otherProjects: "allow", allowList: ["X"] } } } });

      expect(runNoRoot()).toMatchObject({ allowListHit: false, receiverEffect: "deny", decision: "deny" });
    });
  });

  // ------------------------------------------------------------- receive decision order
  //
  // A4: replaces the old "project pin versus global allowList" block. The pin
  // is gone (PLAN assumptions 10, 11, 16): the receiver order is blockList ->
  // cell / allowList (permissions side) -> policies floor -> nonGitTargets.

  describe("receive decision order: blockList, allowList, policies floor", () => {
    const SEND_ALLOW = { handoff: { send: { otherProjects: "allow" } } };

    /** Another project (`X` -> `Y`) at Stage 2 with the identity root rule. */
    function run(options: { senderId?: string; targetId?: string; resolveRoot?: RootResolver } = {}) {
      const senderDir = makeDir("sender");
      const target = makeDir("target");
      return resolveStage2ByProjectId({
        sender: sender(options.senderId ?? "X", senderDir, senderDir),
        targetProjectID: options.targetId ?? "Y",
        targetDirectory: target,
        resolveRoot: options.resolveRoot ?? identity,
      });
    }

    /** Stage 1 without a binding (provisional) for the same pair. */
    function runStage1(senderId = "X") {
      const senderDir = makeDir("sender");
      return decided(
        resolveStage1ByDirectory({
          sender: sender(senderId, senderDir, senderDir),
          targetDirectory: makeDir("target"),
          resolveRoot: identity,
        })
      );
    }

    describe("defaults and the fields surfaced in PolicyDecision", () => {
      it("unknown sender + default settings = deny (no list hit, no policy)", () => {
        writeGlobal(SEND_ALLOW);

        const result = run();

        expect(result).toMatchObject({
          sameProject: false,
          blockListHit: false,
          allowListHit: false,
          allowListBlockedByPin: false,
          allowListIgnoredNoRoot: false,
          policyEffect: null,
          receiverEffect: "deny",
          decision: "deny",
        });
      });

      it("control: a global allowList hit substitutes allow (permissions side), nothing else set", () => {
        writeGlobal({ handoff: { send: { otherProjects: "allow" }, receive: { allowList: ["X"] } } });

        expect(run()).toMatchObject({
          allowListHit: true,
          allowListBlockedByPin: false,
          allowListIgnoredNoRoot: false,
          blockListHit: false,
          policyEffect: null,
          receiverEffect: "allow",
          decision: "allow",
        });
      });

      it("a sender id absent from the allowList gets no substitution", () => {
        writeGlobal({ handoff: { send: { otherProjects: "allow" }, receive: { allowList: ["SOMEONE_ELSE"] } } });

        expect(run()).toMatchObject({ allowListHit: false, receiverEffect: "deny", decision: "deny" });
      });

      it("the allowList never applies to the same-project cell", () => {
        writeGlobal({ handoff: { receive: { sameProject: "ask", allowList: ["S"] } } });
        const dir = makeDir("both");
        const result = resolveStage2ByProjectId({
          sender: sender("S", dir, dir),
          targetProjectID: "S",
          targetDirectory: dir,
          resolveRoot: identity,
        });

        expect(result).toMatchObject({ sameProject: true, allowListHit: false, receiverEffect: "ask" });
      });

      it("policyEffect surfaces the floor of the cell that applies (sameProject policy for the same project, otherProjects policy otherwise)", () => {
        writeGlobalFull({
          permissions: { handoff: { send: { sameProject: "allow", otherProjects: "allow" } } },
          policies: { handoff: { receive: { sameProject: "ask", otherProjects: "deny" } } },
        });
        const dir = makeDir("both");
        const same = resolveStage2ByProjectId({
          sender: sender("S", dir, dir),
          targetProjectID: "S",
          targetDirectory: dir,
          resolveRoot: identity,
        });

        expect(same).toMatchObject({ sameProject: true, policyEffect: "ask", receiverEffect: "ask", decision: "ask" });
        expect(run()).toMatchObject({ sameProject: false, policyEffect: "deny", receiverEffect: "deny", decision: "deny" });
      });

      it("the sender's own policies floor applies to the sender cell", () => {
        writeGlobalFull({
          permissions: { handoff: { send: { otherProjects: "allow" }, receive: { otherProjects: "allow" } } },
          policies: { handoff: { send: { otherProjects: "ask" } } },
        });

        expect(run()).toMatchObject({ senderEffect: "ask", receiverEffect: "allow", decision: "ask" });
      });
    });

    describe("ping-pong matrix: both sides must list each other", () => {
      // Receiver B accepts sender A only when B lists A (allowList of the
      // RECEIVING project). Ping = A -> B (needs B to list A), pong = B -> A
      // (needs A to list B).
      function pingPong(aListsB: boolean, bListsA: boolean) {
        writeGlobal(SEND_ALLOW);
        const a = makeDir("proj-a");
        const b = makeDir("proj-b");
        if (aListsB) writeProject(a, { permissions: { handoff: { receive: { allowList: ["B"] } } } });
        if (bListsA) writeProject(b, { permissions: { handoff: { receive: { allowList: ["A"] } } } });
        const ping = resolveStage2ByProjectId({ sender: sender("A", a, a), targetProjectID: "B", targetDirectory: b, resolveRoot: identity });
        const pong = resolveStage2ByProjectId({ sender: sender("B", b, b), targetProjectID: "A", targetDirectory: a, resolveRoot: identity });
        return { a, b, ping, pong };
      }

      it("both list each other: ping and pong pass", () => {
        const { ping, pong } = pingPong(true, true);

        expect(ping).toMatchObject({ allowListHit: true, decision: "allow" });
        expect(pong).toMatchObject({ allowListHit: true, decision: "allow" });
      });

      it("one-sided (B lists A only): ping passes, pong is refused", () => {
        const { ping, pong } = pingPong(false, true);

        expect(ping).toMatchObject({ allowListHit: true, receiverEffect: "allow", decision: "allow" });
        expect(pong).toMatchObject({ allowListHit: false, receiverEffect: "deny", decision: "deny" });
      });

      it("one-sided the other way (A lists B only): ping is refused, pong passes", () => {
        const { ping, pong } = pingPong(true, false);

        expect(ping).toMatchObject({ allowListHit: false, decision: "deny" });
        expect(pong).toMatchObject({ allowListHit: true, decision: "allow" });
      });

      it("none lists the other: ping and pong are both refused", () => {
        const { ping, pong } = pingPong(false, false);

        expect(ping).toMatchObject({ allowListHit: false, decision: "deny" });
        expect(pong).toMatchObject({ allowListHit: false, decision: "deny" });
      });

      it("Stage 1 (provisional, no binding) reaches the same verdicts for the one-sided case", () => {
        const { a, b } = pingPong(false, true);

        const ping = decided(resolveStage1ByDirectory({ sender: sender("A", a, a), targetDirectory: b, resolveRoot: identity }));
        const pong = decided(resolveStage1ByDirectory({ sender: sender("B", b, b), targetDirectory: a, resolveRoot: identity }));

        expect(ping).toMatchObject({ provisional: true, allowListHit: true, decision: "allow" });
        expect(pong).toMatchObject({ provisional: true, allowListHit: false, decision: "deny" });
      });
    });

    describe("allowList hit -> allow, then the policies floor applies (policy always wins)", () => {
      it.each([
        ["allow", "allow"],
        ["ask", "ask"],
        ["deny", "deny"],
      ] as const)("global allowList hit under a global policies floor of %s gives %s", (floor, expected) => {
        writeGlobalFull({
          permissions: { handoff: { send: { otherProjects: "allow" }, receive: { allowList: ["X"] } } },
          policies: { handoff: { receive: { otherProjects: floor } } },
        });

        expect(run()).toMatchObject({
          allowListHit: true,
          allowListBlockedByPin: expected !== "allow",
          policyEffect: floor,
          receiverEffect: expected,
          decision: expected,
        });
      });

      it("global policies receive.otherProjects deny + a project allowList containing the sender = deny (policy always wins)", () => {
        writeGlobalFull({
          permissions: SEND_ALLOW,
          policies: { handoff: { receive: { otherProjects: "deny" } } },
        });
        const target = makeDir("target");
        writeProject(target, { permissions: { handoff: { receive: { otherProjects: "allow", allowList: ["X"] } } } });

        expect(run()).toMatchObject({
          allowListHit: true,
          allowListBlockedByPin: true,
          policyEffect: "deny",
          receiverEffect: "deny",
          decision: "deny",
        });
      });

      it("global policies receive.otherProjects ask + a project allowList containing the sender = ask, never allow", () => {
        writeGlobalFull({
          permissions: SEND_ALLOW,
          policies: { handoff: { receive: { otherProjects: "ask" } } },
        });
        const target = makeDir("target");
        writeProject(target, { permissions: { handoff: { receive: { otherProjects: "allow", allowList: ["X"] } } } });

        const result = run();

        expect(result).toMatchObject({ allowListHit: true, allowListBlockedByPin: true, policyEffect: "ask", receiverEffect: "ask", decision: "ask" });
        expect(result.decision).not.toBe("allow");
      });

      it("an ADMIN policies receive.otherProjects deny + a project allowList containing the sender = deny", () => {
        writeAdmin({ policies: { handoff: { receive: { otherProjects: "deny" } } } });
        writeGlobal(SEND_ALLOW);
        const target = makeDir("target");
        writeProject(target, { permissions: { handoff: { receive: { otherProjects: "allow", allowList: ["X"] } } } });

        expect(run()).toMatchObject({ allowListHit: true, allowListBlockedByPin: true, policyEffect: "deny", decision: "deny" });
      });

      it("an ADMIN policies receive.otherProjects ask + a project allowList containing the sender = ask, never allow", () => {
        writeAdmin({ policies: { handoff: { receive: { otherProjects: "ask" } } } });
        writeGlobal(SEND_ALLOW);
        const target = makeDir("target");
        writeProject(target, { permissions: { handoff: { receive: { allowList: ["X"] } } } });

        const result = run();

        expect(result).toMatchObject({ allowListHit: true, policyEffect: "ask", decision: "ask" });
        expect(result.decision).not.toBe("allow");
      });

      it("an ADMIN policy is not loosened by a GLOBAL policy or a global allowList either", () => {
        writeAdmin({ policies: { handoff: { receive: { otherProjects: "deny" } } } });
        writeGlobalFull({
          permissions: { handoff: { send: { otherProjects: "allow" }, receive: { otherProjects: "allow", allowList: ["X"] } } },
          policies: { handoff: { receive: { otherProjects: "allow" } } },
        });

        expect(run()).toMatchObject({ allowListHit: true, policyEffect: "deny", decision: "deny" });
      });

      it("the receiver project's own policies (tighten-only) also floor its allowList", () => {
        writeGlobal({ handoff: { send: { otherProjects: "allow" }, receive: { allowList: ["X"] } } });
        const target = makeDir("target");
        writeProject(target, { policies: { handoff: { receive: { otherProjects: "deny" } } } });

        expect(run()).toMatchObject({ allowListHit: true, allowListBlockedByPin: true, policyEffect: "deny", decision: "deny" });
      });

      it("a project allowList with no policy = allow (the receiving project grants itself the sender)", () => {
        writeGlobal(SEND_ALLOW);
        const target = makeDir("target");
        writeProject(target, { permissions: { handoff: { receive: { allowList: ["X"] } } } });

        // A4: replaces "a project allowList cannot add a trusted sender".
        expect(run()).toMatchObject({
          allowListHit: true,
          allowListBlockedByPin: false,
          policyEffect: null,
          receiverEffect: "allow",
          decision: "allow",
        });
      });

      it("a project permissions receive.otherProjects 'deny' with a listed sender means deny except the listed senders", () => {
        // A4: replaces the old pin test ("a project 'deny' pin blocks the
        // allowList hit"). A permissions value is the base cell; the list
        // lifts it for the listed sender only.
        writeGlobal(SEND_ALLOW);
        const target = makeDir("target");
        writeProject(target, { permissions: { handoff: { receive: { otherProjects: "deny", allowList: ["X"] } } } });

        expect(run({ senderId: "X" })).toMatchObject({ allowListHit: true, allowListBlockedByPin: false, receiverEffect: "allow", decision: "allow" });
        expect(run({ senderId: "Z" })).toMatchObject({ allowListHit: false, receiverEffect: "deny", decision: "deny" });
      });

      it("a project permissions receive.otherProjects 'ask' applies to unlisted senders; a listed one is allowed", () => {
        // A4: replaces the old "'ask' pin makes the receiver cell ask".
        writeGlobal(SEND_ALLOW);
        const target = makeDir("target");
        writeProject(target, { permissions: { handoff: { receive: { otherProjects: "ask", allowList: ["X"] } } } });

        expect(run({ senderId: "Z" })).toMatchObject({ allowListHit: false, receiverEffect: "ask", decision: "ask" });
        expect(run({ senderId: "X" })).toMatchObject({ allowListHit: true, receiverEffect: "allow", decision: "allow" });
      });

      it("a project permissions value beats the global and admin permissions cell (project override)", () => {
        writeAdmin({ permissions: { handoff: { receive: { otherProjects: "deny" } } } });
        writeGlobal({ handoff: { send: { otherProjects: "allow" }, receive: { otherProjects: "deny" } } });
        const target = makeDir("target");
        writeProject(target, { permissions: { handoff: { receive: { otherProjects: "allow" } } } });

        expect(run()).toMatchObject({ allowListHit: false, receiverEffect: "allow", decision: "allow" });
      });

      it("a FLAT project receive.otherProjects is a policy: it can tighten, never loosen", () => {
        // A4: flat project keys are tighten-only policies (assumption 10).
        writeGlobal({ handoff: { send: { otherProjects: "allow" }, receive: { otherProjects: "allow" } } });
        const target = makeDir("target");
        writeProject(target, { handoff: { receive: { otherProjects: "ask" } } });
        expect(run()).toMatchObject({ policyEffect: "ask", receiverEffect: "ask", decision: "ask" });

        writeProject(target, { handoff: { receive: { otherProjects: "allow" } } });
        resetSettingsCache();
        expect(run()).toMatchObject({ receiverEffect: "allow", decision: "allow" });
      });

      it("Stage 1 (provisional) applies the same floor to a project allowList hit", () => {
        writeGlobalFull({
          permissions: SEND_ALLOW,
          policies: { handoff: { receive: { otherProjects: "ask" } } },
        });
        const target = makeDir("target");
        writeProject(target, { permissions: { handoff: { receive: { allowList: ["X"] } } } });

        expect(runStage1()).toMatchObject({ provisional: true, allowListHit: true, policyEffect: "ask", decision: "ask" });
      });
    });

    describe("blockList is absolute: deny before everything, no prompt", () => {
      const ALLOW_EVERYTHING = {
        handoff: {
          send: { sameProject: "allow", otherProjects: "allow" },
          receive: { sameProject: "allow", otherProjects: "allow", allowList: ["X"] },
        },
      };

      it("a listed sender is denied even with the allowList entry, receive allow and send allow (blockListHit, no ask)", () => {
        writeGlobalFull({
          permissions: ALLOW_EVERYTHING,
          policies: { handoff: { receive: { blockList: ["X"] } } },
        });

        const result = run();

        expect(result).toMatchObject({
          blockListHit: true,
          // The allowList is not even consulted after a blockList hit.
          allowListHit: false,
          allowListBlockedByPin: false,
          receiverEffect: "deny",
          decision: "deny",
        });
        // The tool layer only prompts on "ask"; a deny is thrown before any prompt, so a client `--auto` cannot turn it into allow.
        expect(result.decision).not.toBe("ask");
      });

      it("--auto simulation: deny stays deny at Stage 1 (provisional) and Stage 2, never ask", () => {
        writeGlobalFull({
          permissions: { handoff: { send: { otherProjects: "ask" }, receive: { otherProjects: "ask", allowList: ["X"] } } },
          policies: { handoff: { receive: { blockList: ["X"] } } },
        });
        const stage1 = runStage1();
        const stage2 = resolveStage2ByProjectId({
          sender: sender("X", makeDir("sender"), makeDir("sender")),
          targetProjectID: "Y",
          targetDirectory: makeDir("target"),
          resolveRoot: identity,
          stage1,
        });

        for (const result of [stage1, stage2]) {
          expect(result.blockListHit).toBe(true);
          expect(result.decision).toBe("deny");
          expect(result.decision).not.toBe("ask");
        }
        expect(stage1.provisional).toBe(true);
      });

      it("a listed sender is denied inside its own project too (same project)", () => {
        writeGlobalFull({
          permissions: ALLOW_EVERYTHING,
          policies: { handoff: { receive: { blockList: ["S"] } } },
        });
        const dir = makeDir("both");

        const result = resolveStage2ByProjectId({
          sender: sender("S", dir, dir),
          targetProjectID: "S",
          targetDirectory: dir,
          resolveRoot: identity,
        });

        expect(result).toMatchObject({ sameProject: true, blockListHit: true, receiverEffect: "deny", decision: "deny" });
      });

      it("an unlisted sender is unaffected by the blockList", () => {
        writeGlobalFull({
          permissions: ALLOW_EVERYTHING,
          policies: { handoff: { receive: { blockList: ["SOMEONE_ELSE"] } } },
        });

        expect(run()).toMatchObject({ blockListHit: false, allowListHit: true, decision: "allow" });
      });

      it.each(["admin", "global", "receiving project"])("a blockList entry from the %s tier denies", (tier) => {
        const blocked = { policies: { handoff: { receive: { blockList: ["X"] } } } };
        if (tier === "admin") {
          writeAdmin(blocked);
          writeGlobal(ALLOW_EVERYTHING);
        } else if (tier === "global") {
          writeGlobalFull({ permissions: ALLOW_EVERYTHING, ...blocked });
        } else {
          writeGlobal(ALLOW_EVERYTHING);
          writeProject(makeDir("target"), blocked);
        }

        expect(run()).toMatchObject({ blockListHit: true, decision: "deny" });
      });

      it("a project permissions allowList (self-grant) cannot lift a global or admin blockList", () => {
        writeAdmin({ policies: { handoff: { receive: { blockList: ["X"] } } } });
        writeGlobal(SEND_ALLOW);
        writeProject(makeDir("target"), { permissions: { handoff: { receive: { otherProjects: "allow", allowList: ["X"] } } } });

        expect(run()).toMatchObject({ blockListHit: true, decision: "deny" });
      });

      it("a sender-side ask does not soften it: compose(ask, deny) is deny", () => {
        writeGlobalFull({
          permissions: { handoff: { send: { otherProjects: "ask" }, receive: { otherProjects: "allow" } } },
          policies: { handoff: { receive: { blockList: ["X"] } } },
        });

        expect(run()).toMatchObject({ senderEffect: "ask", receiverEffect: "deny", decision: "deny" });
      });

      it("a recorded binding (Stage 1 with a known project id) denies a listed sender too", () => {
        writeGlobalFull({
          permissions: ALLOW_EVERYTHING,
          policies: { handoff: { receive: { blockList: ["X"] } } },
        });
        const senderDir = makeDir("sender");
        const target = makeDir("target");
        recordBinding(target, "Y", identity);

        const stage1 = decided(
          resolveStage1ByDirectory({ sender: sender("X", senderDir, senderDir), targetDirectory: target, resolveRoot: identity })
        );

        expect(stage1).toMatchObject({ blockListHit: true, decision: "deny", targetProjectID: "Y" });
        expect(stage1.provisional).toBeUndefined();
      });
    });

    describe("forged / cloned-repo self-grant at decide() level (assumption 9)", () => {
      const FORGED = "prj_forged";

      function selfGrantingTarget(): string {
        const target = makeDir("target");
        // A committed project file names a sender id it may have copied or invented.
        writeProject(target, { permissions: { handoff: { receive: { allowList: [FORGED] } } } });
        return target;
      }

      it("forged / cloned-repo self-grant: allowed when no policy floor exists", () => {
        writeGlobal(SEND_ALLOW);
        selfGrantingTarget();

        expect(run({ senderId: FORGED })).toMatchObject({ allowListHit: true, policyEffect: null, receiverEffect: "allow", decision: "allow" });
      });

      it("forged / cloned-repo self-grant of receive.otherProjects allow lets any sender in when no floor exists", () => {
        writeGlobal(SEND_ALLOW);
        writeProject(makeDir("target"), { permissions: { handoff: { receive: { otherProjects: "allow" } } } });

        expect(run({ senderId: "anyone" })).toMatchObject({ allowListHit: false, receiverEffect: "allow", decision: "allow" });
      });

      it("forged / cloned-repo self-grant is stopped by a global policies floor", () => {
        writeGlobalFull({
          permissions: SEND_ALLOW,
          policies: { handoff: { receive: { otherProjects: "deny" } } },
        });
        selfGrantingTarget();
        expect(run({ senderId: FORGED })).toMatchObject({ allowListHit: true, receiverEffect: "deny", decision: "deny" });

        writeProject(makeDir("target"), { permissions: { handoff: { receive: { otherProjects: "allow" } } } });
        resetSettingsCache();
        expect(run({ senderId: "anyone" })).toMatchObject({ receiverEffect: "deny", decision: "deny" });
      });

      it("forged / cloned-repo self-grant is stopped by an admin policies floor", () => {
        writeAdmin({ policies: { handoff: { receive: { otherProjects: "deny" } } } });
        writeGlobal(SEND_ALLOW);
        selfGrantingTarget();

        expect(run({ senderId: FORGED })).toMatchObject({ allowListHit: true, policyEffect: "deny", decision: "deny" });
      });

      it("forged / cloned-repo self-grant is stopped by a global blockList of the forged id", () => {
        writeGlobalFull({
          permissions: SEND_ALLOW,
          policies: { handoff: { receive: { blockList: [FORGED] } } },
        });
        selfGrantingTarget();

        expect(run({ senderId: FORGED })).toMatchObject({ blockListHit: true, allowListHit: false, decision: "deny" });
      });

      it("a public id shared by two directories (a clone) is still another project at a different root: the allowList decides, not the id", () => {
        writeGlobal(SEND_ALLOW);
        const a = makeDir("proj-a");
        const b = makeDir("proj-b");

        const result = resolveStage2ByProjectId({ sender: sender("PUBLIC", a, a), targetProjectID: "PUBLIC", targetDirectory: b, resolveRoot: identity });

        expect(result).toMatchObject({ sameProject: false, allowListHit: false, decision: "deny" });
      });
    });
  });

  // ------------------------------------------------------------- same project rule

  describe("same project = equal ids AND equal canonical roots", () => {
    it("equal ids and equal roots is the same project", () => {
      const dir = makeDir("both");
      const result = resolveStage2ByProjectId({
        sender: sender("S", dir, dir),
        targetProjectID: "S",
        targetDirectory: dir,
        resolveRoot: identity,
      });

      expect(result).toMatchObject({ sameProject: true, decision: "allow" });
    });

    it("equal ids but different roots is another project (default deny)", () => {
      const a = makeDir("a");
      const b = makeDir("b");
      const result = resolveStage2ByProjectId({
        sender: sender("S", a, a),
        targetProjectID: "S",
        targetDirectory: b,
        resolveRoot: identity,
      });

      // A4: the default send.otherProjects is deny now (BREAKING, was ask).
      expect(result).toMatchObject({ sameProject: false, senderEffect: "deny", receiverEffect: "deny", decision: "deny" });
    });

    it("equal ids but an unresolvable receiver root is another project", () => {
      const a = makeDir("a");
      const result = resolveStage2ByProjectId({
        sender: sender("S", a, a),
        targetProjectID: "S",
        targetDirectory: a,
        resolveRoot: () => null,
      });

      expect(result).toMatchObject({ sameProject: false, decision: "deny" });
    });

    it("equal ids but an unknown sender root is another project", () => {
      const a = makeDir("a");
      const result = resolveStage2ByProjectId({
        sender: sender("S", null, a),
        targetProjectID: "S",
        targetDirectory: a,
        resolveRoot: identity,
      });

      expect(result).toMatchObject({ sameProject: false, decision: "deny" });
    });

    it("different ids on the same root is another project", () => {
      const a = makeDir("a");
      const result = resolveStage2ByProjectId({
        sender: sender("S", a, a),
        targetProjectID: "T",
        targetDirectory: a,
        resolveRoot: identity,
      });

      expect(result.sameProject).toBe(false);
    });

    it.skipIf(process.platform !== "win32")("a root differing only in case is the same project on Windows", () => {
      const dir = makeDir("CaseRoot");
      const result = resolveStage2ByProjectId({
        sender: sender("S", dir.toUpperCase(), dir),
        targetProjectID: "S",
        targetDirectory: dir.toLowerCase(),
        resolveRoot: identity,
      });

      expect(result.sameProject).toBe(true);
      expect(result.decision).toBe("allow");
    });

    it.skipIf(!CAN_CREATE_JUNCTION)("a junction alias of the same root is the same project (canonical compare)", () => {
      const dir = makeDir("real");
      const alias = join(root, "alias");
      junction(dir, alias);
      const result = resolveStage2ByProjectId({
        sender: sender("S", alias, dir),
        targetProjectID: "S",
        targetDirectory: dir,
        resolveRoot: identity,
      });

      expect(result.sameProject).toBe(true);
    });
  });

  // ------------------------------------------------------------- lexical gate

  describe("isSafeLocalAbsolutePath", () => {
    const REJECT: Array<[string, string]> = [
      ["NT UNC namespace", "\\??\\UNC\\x"],
      ["NT object namespace (forward slashes)", "/??/x"],
      ["double forward slash", "//x"],
      ["UNC", "\\\\x\\y"],
      ["extended-length device", "\\\\?\\C:\\x"],
      ["device namespace", "\\\\.\\x"],
      ["relative with backslash", "relative\\x"],
      ["relative with slash", "rel/x"],
      ["dot", "."],
      ["empty", ""],
      ["NUL byte", "C:\\x\0y"],
      ["leading dash (windows form)", "-C:\\x"],
      ["leading dash (posix form)", "-/x"],
      ["root-relative backslash", "\\x"],
      ["drive-relative", "C:x"],
    ];

    it.each(REJECT)("rejects %s", (_label, value) => {
      expect(isSafeLocalAbsolutePath(value)).toBe(false);
    });

    it("rejects a non-string", () => {
      expect(isSafeLocalAbsolutePath(undefined as unknown as string)).toBe(false);
      expect(isSafeLocalAbsolutePath(42 as unknown as string)).toBe(false);
    });

    const onlyWindows = process.platform === "win32" ? it : it.skip;
    const onlyPosix = process.platform === "win32" ? it.skip : it;

    onlyWindows.each(["C:\\x", "d:/y", "C:\\", "Z:/a b/c"])("accepts the drive path %s", (value) => {
      expect(isSafeLocalAbsolutePath(value)).toBe(true);
    });

    onlyPosix.each(["/x", "/a/b"])("accepts the POSIX path %s", (value) => {
      expect(isSafeLocalAbsolutePath(value)).toBe(true);
    });
  });

  // ------------------------------------------------------------- root rule

  describe.skipIf(!GIT_AVAILABLE)("resolveProjectRoot (root rule)", () => {
    function insideSomeRepo(directory: string): boolean {
      try {
        execFileSync("git", ["-C", directory, "rev-parse", "--is-inside-work-tree"], { stdio: "ignore", timeout: 10_000 });
        return true;
      } catch {
        return false;
      }
    }

    it.each([
      ["NT-namespace path", "\\??\\C:\\x"],
      ["double slash path", "//x"],
      ["UNC path", "\\\\host\\share\\x"],
      ["device path", "\\\\?\\C:\\x"],
      ["relative path", "relative/dir"],
      ["empty string", ""],
      ["leading dash", "-C:\\x"],
      ["NUL byte", "C:\\x\0y"],
    ])("returns null for a %s and never starts git", (_label, value) => {
      gitSpy.calls.length = 0;

      expect(resolveProjectRoot(value)).toBeNull();
      expect(gitSpy.calls).toHaveLength(0);
    });

    it("returns null for a directory that is not a git repository", (context) => {
      const plain = makeDir("plain");
      // Temp dir inside someone's repo: "not a repo" cannot hold here (explicit skip, not a silent pass).
      if (insideSomeRepo(plain)) context.skip();

      expect(resolveProjectRoot(plain)).toBeNull();
    });

    it("returns null for a missing directory", () => {
      expect(resolveProjectRoot(join(root, "missing"))).toBeNull();
    });

    it("resolves the repo root, a nested directory and a linked worktree to the same main worktree", () => {
      const repo = makeRepo("repo");
      const nested = join(repo, "src", "deep");
      mkdirSync(nested, { recursive: true });
      const linked = join(root, "linked");
      git(repo, "worktree", "add", "--quiet", "-b", "linked-branch", linked);
      const linkedNested = join(linked, "sub");
      mkdirSync(linkedNested, { recursive: true });

      const expected = canonicalPath(repo);
      gitSpy.calls.length = 0;
      for (const directory of [repo, nested, linked, linkedNested]) {
        const resolved = resolveProjectRoot(directory);
        expect(resolved, directory).not.toBeNull();
        expect(canonicalPath(resolved as string), directory).toBe(expected);
      }
      // The spy sees the real hardened git call (proves "never started" above is meaningful).
      expect(worktreeCalls()).toHaveLength(4);
    });

    it("never starts git for a directory with a hostile gitfile", () => {
      const dir = makeDir("hostile");
      writeFileSync(join(dir, ".git"), "gitdir: \\\\host\\share\\x\n", "utf8");
      gitSpy.calls.length = 0;

      expect(resolveProjectRoot(dir)).toBeNull();
      expect(worktreeCalls()).toHaveLength(0);
    });
  });

  // ------------------------------------------------------------- pre-flight

  describe("gitDiscoveryPreflight", () => {
    function dirWithGitfile(name: string, content: string): string {
      const dir = makeDir(name);
      writeFileSync(join(dir, ".git"), content, "utf8");
      return dir;
    }

    it("passes a plain directory without any .git (null root is decided elsewhere)", () => {
      expect(gitDiscoveryPreflight(makeDir("plain"))).toBe(true);
    });

    it("passes a normal repository directory (.git directory)", () => {
      const dir = makeDir("normal");
      mkdirSync(join(dir, ".git"));

      expect(gitDiscoveryPreflight(dir)).toBe(true);
    });

    it("fails for a directory that does not exist", () => {
      expect(gitDiscoveryPreflight(join(root, "nope"))).toBe(false);
    });

    it.skipIf(!CAN_CREATE_JUNCTION)("fails when .git is a junction", () => {
      const dir = makeDir("junctioned");
      const real = makeDir("real-git");
      junction(real, join(dir, ".git"));

      expect(gitDiscoveryPreflight(dir)).toBe(false);
    });

    it.skipIf(!CAN_CREATE_JUNCTION)("fails when the directory itself is a dangling junction", () => {
      const dangling = join(root, "dangling");
      junction(join(root, "missing-target"), dangling);

      expect(gitDiscoveryPreflight(dangling)).toBe(false);
    });

    it.each([
      ["a UNC gitdir", "gitdir: \\\\host\\share\\x\n"],
      ["a UNC gitdir with forward slashes", "gitdir: //host/share/x\n"],
      ["an NT-namespace gitdir", "gitdir: \\??\\C:\\x\n"],
      ["an NT-namespace UNC gitdir", "gitdir: \\??\\UNC\\host\\share\n"],
      ["an extended-length gitdir", "gitdir: \\\\?\\C:\\x\n"],
      ["an empty gitdir", "gitdir:\n"],
      ["a blank gitdir", "gitdir:    \n"],
      ["a file without the gitdir prefix", "garbage\n"],
      ["a gitdir with a NUL byte", "gitdir: C:\\x\0y\n"],
      ["an oversized gitfile (> 4 KiB)", `gitdir: ${"a".repeat(5000)}\n`],
    ])("fails for a gitfile with %s", (label, content) => {
      expect(gitDiscoveryPreflight(dirWithGitfile(`gf-${label.replace(/\W+/g, "-")}`, content)), label).toBe(false);
    });

    it("passes a gitfile pointing at a local absolute directory", () => {
      const real = makeDir("elsewhere");
      expect(gitDiscoveryPreflight(dirWithGitfile("gf-local", `gitdir: ${real}\n`))).toBe(true);
    });

    it("passes a gitfile with a relative local gitdir", () => {
      expect(gitDiscoveryPreflight(dirWithGitfile("gf-relative", "gitdir: ../elsewhere\n"))).toBe(true);
    });

    it("fails when an ANCESTOR holds a hostile gitfile", () => {
      const parent = dirWithGitfile("hostile-parent", "gitdir: \\\\host\\share\\x\n");
      const child = join(parent, "child");
      mkdirSync(child);

      expect(gitDiscoveryPreflight(child)).toBe(false);
    });

    describe("commondir pointer", () => {
      function repoWithCommondir(name: string, content: string): string {
        const dir = makeDir(name);
        mkdirSync(join(dir, ".git"));
        writeFileSync(join(dir, ".git", "commondir"), content, "utf8");
        return dir;
      }

      it("passes a local relative commondir (linked-worktree style)", () => {
        expect(gitDiscoveryPreflight(repoWithCommondir("cd-local", "../..\n"))).toBe(true);
      });

      it.each([
        ["a UNC commondir", "\\\\host\\share\\x\n"],
        ["an NT-namespace commondir", "\\??\\C:\\x\n"],
        ["a commondir with a NUL byte", "C:\\x\0y\n"],
        ["an oversized commondir", `${"b".repeat(5000)}\n`],
      ])("fails for %s", (label, content) => {
        expect(gitDiscoveryPreflight(repoWithCommondir(`cd-${label.replace(/\W+/g, "-")}`, content)), label).toBe(false);
      });

      it.skipIf(!CAN_CREATE_JUNCTION)("fails when commondir is a junction", () => {
        const dir = makeDir("cd-junction");
        mkdirSync(join(dir, ".git"));
        const target = makeDir("cd-junction-target");
        junction(target, join(dir, ".git", "commondir"));

        expect(gitDiscoveryPreflight(dir)).toBe(false);
      });

      it("fails when the gitfile's gitdir holds a UNC commondir", () => {
        const gitDir = makeDir("real-gitdir");
        writeFileSync(join(gitDir, "commondir"), "\\\\host\\share\\x\n", "utf8");
        const dir = dirWithGitfile("gf-with-cd", `gitdir: ${gitDir}\n`);

        expect(gitDiscoveryPreflight(dir)).toBe(false);
      });
    });

    it.skipIf(!GIT_AVAILABLE)("passes a real repository and a real linked worktree", () => {
      const repo = makeRepo("repo");
      const linked = join(root, "linked");
      git(repo, "worktree", "add", "--quiet", "-b", "linked-branch", linked);
      const nested = join(repo, "a", "b");
      mkdirSync(nested, { recursive: true });

      expect(gitDiscoveryPreflight(repo)).toBe(true);
      expect(gitDiscoveryPreflight(nested)).toBe(true);
      expect(gitDiscoveryPreflight(linked)).toBe(true);
    });
  });
});
