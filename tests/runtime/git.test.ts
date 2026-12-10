/**
 * Unit tests for the read-only git helpers (`src/runtime/git.ts`, Phase 4a).
 *
 * These run against THROWAWAY repositories created under the OS temp
 * directory — never against this project's repository, and nothing here ever
 * mutates a repo the developer cares about. Every `git` invocation is scoped
 * with `-C <temp repo>` / `cwd: <temp repo>`.
 *
 * The whole suite skips itself when `git` is not on PATH.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Pass-through spy on `execFileSync`: records argv and options of every call
// (the hardened-invocation tests below inspect them), still runs real git.
const execSpy = vi.hoisted(() => ({
  calls: [] as Array<{ file: unknown; args: string[]; options: Record<string, unknown> }>,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: ((file: unknown, args: string[], options: Record<string, unknown>) => {
      execSpy.calls.push({ file, args, options });
      return (actual.execFileSync as (...a: unknown[]) => unknown)(file, args, options);
    }) as typeof actual.execFileSync,
  };
});

import {
  branchExists,
  getMainWorktreeBranch,
  getMainWorktreePath,
  getMainWorktreePathHardened,
  isGitRepo,
} from "../../src/runtime/git";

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

/**
 * Run git inside `cwd`, with the developer's own identity, signing and default
 * branch settings neutralised so the scratch repos are identical everywhere.
 */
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
      "-c",
      "advice.detachedHead=false",
      ...args,
    ],
    { cwd, stdio: "ignore", timeout: 30_000, windowsHide: true }
  );
}

describe.skipIf(!GIT_AVAILABLE)("runtime/git (real temp repositories)", () => {
  /** Parent of every scratch directory this suite creates. */
  let root: string;
  /** Repo on branch `main`, with a `feature` branch and a linked worktree. */
  let repo: string;
  /** Linked worktree of `repo`, checked out on `linked-branch`. */
  let linkedWorktree: string;
  /** Second repo, left with a DETACHED HEAD. */
  let detachedRepo: string;
  /** A plain directory: no `.git`, never initialised. */
  let plainDirectory: string;
  /** A path that does not exist at all. */
  let missingDirectory: string;
  /**
   * `true` when the temp directory itself happens to live inside someone's
   * repository. Then "a plain temp dir is not a repo" cannot hold, and that
   * single assertion is skipped instead of failing spuriously.
   */
  let tempIsInsideRepo = false;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "session-manager-git-"));
    tempIsInsideRepo = isGitRepo(root);

    repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "--quiet");
    git(repo, "commit", "--allow-empty", "--quiet", "-m", "initial");
    // `-M` renames whatever the local default branch is, so the name is ours.
    git(repo, "branch", "-M", "main");
    git(repo, "branch", "feature");

    linkedWorktree = join(root, "linked");
    git(repo, "worktree", "add", "--quiet", "-b", "linked-branch", linkedWorktree);

    detachedRepo = join(root, "detached");
    mkdirSync(detachedRepo, { recursive: true });
    git(detachedRepo, "init", "--quiet");
    git(detachedRepo, "commit", "--allow-empty", "--quiet", "-m", "initial");
    git(detachedRepo, "checkout", "--quiet", "--detach", "HEAD");

    plainDirectory = join(root, "plain");
    mkdirSync(plainDirectory, { recursive: true });

    missingDirectory = join(root, "does-not-exist");
  });

  afterAll(() => {
    if (root) {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  describe("isGitRepo", () => {
    it("is true inside a work tree", () => {
      expect(isGitRepo(repo)).toBe(true);
    });

    it("is true inside a linked worktree", () => {
      expect(isGitRepo(linkedWorktree)).toBe(true);
    });

    it("is true with a detached HEAD", () => {
      expect(isGitRepo(detachedRepo)).toBe(true);
    });

    it("is false for a directory that is not a repository", () => {
      if (tempIsInsideRepo) {
        // The temp directory is itself inside a repo on this machine; the
        // helper would correctly report `true` for its children.
        expect(isGitRepo(plainDirectory)).toBe(true);
        return;
      }
      expect(isGitRepo(plainDirectory)).toBe(false);
    });

    it("is false for a path that does not exist, and never throws", () => {
      expect(isGitRepo(missingDirectory)).toBe(false);
    });
  });

  describe("branchExists", () => {
    it("finds the checked-out branch", () => {
      expect(branchExists(repo, "main")).toBe(true);
    });

    it("finds a branch that is not checked out", () => {
      expect(branchExists(repo, "feature")).toBe(true);
    });

    it("finds a branch of the repo through a linked worktree", () => {
      expect(branchExists(linkedWorktree, "main")).toBe(true);
    });

    it("is false for an unknown branch", () => {
      expect(branchExists(repo, "no-such-branch")).toBe(false);
    });

    it("does not accept a tag or a raw commit as a branch", () => {
      git(repo, "tag", "v-test");

      expect(branchExists(repo, "v-test")).toBe(false);
      expect(branchExists(repo, "HEAD")).toBe(false);
    });

    it("is false with a detached HEAD asked for a missing branch", () => {
      expect(branchExists(detachedRepo, "main")).toBe(true);
      expect(branchExists(detachedRepo, "feature")).toBe(false);
    });

    it("is false outside a repository, and never throws", () => {
      expect(branchExists(missingDirectory, "main")).toBe(false);
    });
  });

  describe("getMainWorktreeBranch", () => {
    it("returns the branch checked out in the main worktree", () => {
      expect(getMainWorktreeBranch(repo)).toBe("main");
    });

    it("returns the MAIN worktree's branch when asked from a linked one", () => {
      // The linked worktree is on `linked-branch`; the answer must still be
      // the main worktree's branch.
      expect(getMainWorktreeBranch(linkedWorktree)).toBe("main");
    });

    it("returns null for a detached HEAD instead of a commit id", () => {
      expect(getMainWorktreeBranch(detachedRepo)).toBeNull();
    });

    it("returns null outside a repository, and never throws", () => {
      expect(getMainWorktreeBranch(missingDirectory)).toBeNull();

      if (!tempIsInsideRepo) {
        expect(getMainWorktreeBranch(plainDirectory)).toBeNull();
      }
    });
  });

  describe("getMainWorktreePath", () => {
    it("returns the main worktree from the main worktree and from a linked one", () => {
      const fromMain = getMainWorktreePath(repo);
      const fromLinked = getMainWorktreePath(linkedWorktree);

      expect(fromMain).not.toBeNull();
      expect(resolve(fromMain as string).toLowerCase()).toBe(realpathSync.native(repo).toLowerCase());
      expect(fromLinked).toBe(fromMain);
    });

    it("returns null outside a repository, and never throws", () => {
      expect(getMainWorktreePath(missingDirectory)).toBeNull();
    });
  });

  describe("getMainWorktreePathHardened (Epic K root rule)", () => {
    const sameDirectory = (a: string | null, b: string) =>
      a !== null && realpathSync.native(resolve(a)).toLowerCase() === realpathSync.native(b).toLowerCase();

    it("resolves the repo root, a nested directory and a linked worktree to the MAIN worktree", () => {
      const nested = join(repo, "src", "deep");
      mkdirSync(nested, { recursive: true });
      const linkedNested = join(linkedWorktree, "sub");
      mkdirSync(linkedNested, { recursive: true });

      for (const directory of [repo, nested, linkedWorktree, linkedNested]) {
        expect(sameDirectory(getMainWorktreePathHardened(directory), repo), directory).toBe(true);
      }
    });

    it("agrees with the plain getMainWorktreePath", () => {
      expect(getMainWorktreePathHardened(repo)).toBe(getMainWorktreePath(repo));
      expect(getMainWorktreePathHardened(linkedWorktree)).toBe(getMainWorktreePath(linkedWorktree));
    });

    it("returns null outside a repository and for a missing directory, and never throws", () => {
      expect(getMainWorktreePathHardened(missingDirectory)).toBeNull();
      if (!tempIsInsideRepo) {
        expect(getMainWorktreePathHardened(plainDirectory)).toBeNull();
      }
    });

    it("runs git with the hardening flags, an argv array and no shell", () => {
      execSpy.calls.length = 0;
      getMainWorktreePathHardened(repo);

      const call = execSpy.calls.at(-1);
      expect(call).toBeDefined();
      expect(call?.file).toBe("git");
      const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
      expect(call?.args).toEqual([
        "-c",
        "core.fsmonitor=false",
        "-c",
        `core.hooksPath=${nullDevice}`,
        "-C",
        repo,
        "worktree",
        "list",
        "--porcelain",
      ]);
      expect(call?.options.shell).toBeUndefined();
      expect(call?.options.windowsHide).toBe(true);
      expect(call?.options.timeout).toBeGreaterThan(0);
    });

    it("sets GIT_OPTIONAL_LOCKS=0 and GIT_TERMINAL_PROMPT=0 and drops inherited repository env vars", () => {
      const backup: Record<string, string | undefined> = {};
      const inherited = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"];
      for (const name of [...inherited, "GIT_OPTIONAL_LOCKS", "GIT_TERMINAL_PROMPT"]) backup[name] = process.env[name];
      try {
        // Hostile inherited values: if they leaked into git, discovery would not start at `repo`.
        process.env.GIT_DIR = join(root, "elsewhere", ".git");
        process.env.GIT_WORK_TREE = join(root, "elsewhere");
        process.env.GIT_COMMON_DIR = join(root, "elsewhere", ".git");
        process.env.GIT_INDEX_FILE = join(root, "elsewhere", "index");
        process.env.GIT_OPTIONAL_LOCKS = "1";
        process.env.GIT_TERMINAL_PROMPT = "1";
        execSpy.calls.length = 0;

        const result = getMainWorktreePathHardened(repo);

        expect(sameDirectory(result, repo)).toBe(true);
        const env = execSpy.calls.at(-1)?.options.env as NodeJS.ProcessEnv;
        for (const name of inherited) expect(env[name], name).toBeUndefined();
        expect(env.GIT_OPTIONAL_LOCKS).toBe("0");
        expect(env.GIT_TERMINAL_PROMPT).toBe("0");
        // The caller's own environment is not modified.
        expect(process.env.GIT_DIR).toBe(join(root, "elsewhere", ".git"));
      } finally {
        for (const [name, value] of Object.entries(backup)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
    });

    it("does not set GIT_CEILING_DIRECTORIES (normal discovery climbs to the repository root)", () => {
      execSpy.calls.length = 0;
      getMainWorktreePathHardened(join(repo, "src", "deep"));

      const env = execSpy.calls.at(-1)?.options.env as NodeJS.ProcessEnv;
      // Only whatever the caller already had is forwarded: the helper adds no ceiling of its own.
      expect(env.GIT_CEILING_DIRECTORIES).toBe(process.env.GIT_CEILING_DIRECTORIES);
    });
  });
});
