/**
 * Epic K / K5: receiver-side handoff/notify policy (`src/runtime/handoff-policy.ts`).
 *
 * Written from the behaviour spec (compose, binding cache, two resolver
 * stages, same-project rule, pin vs allowList, fail-closed no-root path,
 * root rule + git-discovery pre-flight), independent of the code author.
 *
 * Isolation: HOME/USERPROFILE point at a throwaway home so the real global
 * `~/.config/opencode/opencode.jsonc` is never read. Most resolver cases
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
  type PolicySender,
  type RootResolver,
} from "../../src/runtime/handoff-policy";
import { resetLogger } from "../../src/runtime/logger";
import { CAN_CREATE_JUNCTION } from "../link-support";
import {
  canonicalPath,
  getHandoffProvenance,
  isSafeLocalAbsolutePath,
  loadSettings,
  resetSettingsCache,
} from "../../src/runtime/settings";

const EFFECTS: Effect[] = ["allow", "ask", "deny"];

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
    resetSettingsCache();
    resetBindingCache();
    gitSpy.calls.length = 0;
  });

  afterEach(() => {
    process.env.HOME = homeBackup.HOME;
    process.env.USERPROFILE = homeBackup.USERPROFILE;
    resetSettingsCache();
    resetBindingCache();
    resetLogger();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  function pluginConfig(options: unknown): string {
    return JSON.stringify({ plugins: [{ package: "opencode-session-manager", options }] });
  }

  function writeGlobal(options: unknown): void {
    const dir = join(home, ".config", "opencode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "opencode.jsonc"), pluginConfig(options), "utf8");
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
        senderEffect: "ask",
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
      writeProject(target, { handoff: { receive: { otherProjects: "deny" } } });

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
            receive: { sameProject: cell, otherProjects: cell, allowList: [] },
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

  // ------------------------------------------------------------- pin vs allowList

  describe("project pin versus global allowList", () => {
    function scenario(project: unknown | undefined, globalReceive: Record<string, unknown> = {}) {
      writeGlobal({
        handoff: { send: { otherProjects: "allow" }, receive: { allowList: ["X"], ...globalReceive } },
      });
      const senderDir = makeDir("sender");
      const target = makeDir("target");
      if (project !== undefined) writeProject(target, project);
      return {
        target,
        result: resolveStage2ByProjectId({
          sender: sender("X", senderDir, senderDir),
          targetProjectID: "Y",
          targetDirectory: target,
          resolveRoot: identity,
        }),
      };
    }

    it("control: an allowList hit with no project key substitutes allow", () => {
      const { result } = scenario(undefined);

      expect(result).toMatchObject({
        allowListHit: true,
        allowListBlockedByPin: false,
        allowListIgnoredNoRoot: false,
        receiverEffect: "allow",
        decision: "allow",
      });
    });

    it("a project receive.otherProjects 'ask' pin blocks the allowList hit (receiver stays deny)", () => {
      const { target, result } = scenario({ handoff: { receive: { otherProjects: "ask" } } });

      expect(getHandoffProvenance(loadSettings(target)).receivePinned.otherProjects).toBe("ask");
      expect(result).toMatchObject({
        allowListHit: true,
        allowListBlockedByPin: true,
        receiverEffect: "deny",
        decision: "deny",
      });
    });

    it("a project 'deny' pin blocks the allowList hit even over a global allow", () => {
      const { result } = scenario({ handoff: { receive: { otherProjects: "deny" } } }, { otherProjects: "allow" });

      expect(result).toMatchObject({ allowListBlockedByPin: true, receiverEffect: "deny", decision: "deny" });
    });

    it("a project 'ask' pin over a global allow makes the receiver cell ask", () => {
      const { result } = scenario({ handoff: { receive: { otherProjects: "ask" } } }, { otherProjects: "allow" });

      expect(result).toMatchObject({ allowListHit: true, allowListBlockedByPin: true, receiverEffect: "ask", decision: "ask" });
    });

    it("a project allowList cannot add a trusted sender", () => {
      writeGlobal({ handoff: { send: { otherProjects: "allow" } } });
      const senderDir = makeDir("sender");
      const target = makeDir("target");
      writeProject(target, { handoff: { receive: { allowList: ["X"] } } });
      const result = resolveStage2ByProjectId({
        sender: sender("X", senderDir, senderDir),
        targetProjectID: "Y",
        targetDirectory: target,
        resolveRoot: identity,
      });

      expect(result).toMatchObject({ allowListHit: false, receiverEffect: "deny", decision: "deny" });
    });

    it("a sender id absent from the allowList gets no substitution", () => {
      writeGlobal({ handoff: { send: { otherProjects: "allow" }, receive: { allowList: ["SOMEONE_ELSE"] } } });
      const senderDir = makeDir("sender");
      const result = resolveStage2ByProjectId({
        sender: sender("X", senderDir, senderDir),
        targetProjectID: "Y",
        targetDirectory: makeDir("target"),
        resolveRoot: identity,
      });

      expect(result).toMatchObject({ allowListHit: false, receiverEffect: "deny" });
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

      expect(result).toMatchObject({ sameProject: false, senderEffect: "ask", receiverEffect: "deny", decision: "deny" });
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
