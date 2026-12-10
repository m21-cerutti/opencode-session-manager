/**
 * Minimal, read-only git helpers for `session_handoff`'s `baseBranch`
 * resolution. Plain `git` via `node:child_process`, no dependency on the
 * sibling opencode-git-worktree plugin.
 *
 * Every call is argv-array `execFileSync` (never a shell string), has a
 * timeout, and never throws out of this module: a failed/missing git or a
 * non-repo directory is reported as `false`/`null`, not an exception. The
 * caller (session_handoff) decides whether that is a hard error (an
 * explicit `baseBranch` could not be validated) or a silent skip (no
 * `baseBranch` was requested).
 */

import { execFileSync } from "node:child_process";

const GIT_TIMEOUT_MS = 5000;

/**
 * Run `git -C <directory> <args>`, returning stdout on a zero exit or `null`
 * on any failure — non-zero exit, git not installed (ENOENT), or timeout.
 */
function runGit(directory: string, args: string[]): string | null {
  try {
    return execFileSync("git", ["-C", directory, ...args], {
      timeout: GIT_TIMEOUT_MS,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

/**
 * `true` when `directory` is inside a git work tree. `false` covers both
 * "not a git repo" and "git is not installed" — the two degraded cases the
 * caller treats identically.
 */
export function isGitRepo(directory: string): boolean {
  return runGit(directory, ["rev-parse", "--is-inside-work-tree"]) !== null;
}

/**
 * The absolute path of `directory`'s repository's common git dir (for a
 * linked worktree this is the MAIN repository's `.git`, shared by every
 * worktree; for the main worktree it is its own `.git`). Used to tell which
 * project a linked-worktree directory really belongs to.
 *
 * Runs `git rev-parse --path-format=absolute --git-common-dir` (needs git
 * >= 2.31). Returns `null` (never throws) when `directory` is not a git repo,
 * git is not installed or too old, it times out, or the output is empty.
 */
export function getGitCommonDir(directory: string): string | null {
  const output = runGit(directory, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (output === null) {
    return null;
  }
  const trimmed = output.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** `true` when `refs/heads/<branch>` exists in `directory`'s repo. */
export function branchExists(directory: string, branch: string): boolean {
  return runGit(directory, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]) !== null;
}

/**
 * The path of `directory`'s repository's MAIN worktree: the first entry of
 * `git worktree list --porcelain`. Returns `null` (never throws) when
 * `directory` is not a git repo, git is not installed, or the listing has no
 * worktree line. Used by `session_handoff` (V2) as the default target: a
 * handoff made from a linked worktree lands in the main checkout (Epic F2).
 */
export function getMainWorktreePath(directory: string): string | null {
  const listing = runGit(directory, ["worktree", "list", "--porcelain"]);
  if (listing === null) {
    return null;
  }

  const firstWorktreeLine = listing.split(/\r?\n/).find((line) => line.startsWith("worktree "));
  if (!firstWorktreeLine) {
    return null;
  }
  const mainWorktreePath = firstWorktreeLine.slice("worktree ".length).trim();
  return mainWorktreePath.length > 0 ? mainWorktreePath : null;
}

/**
 * The branch currently checked out in `directory`'s repo's MAIN worktree
 * (never the worktree at `directory` itself, if that happens to be a linked
 * one) — resolved via `git worktree list --porcelain`, whose first entry is
 * always the main worktree, then that worktree's own current branch.
 *
 * Returns `null` (never throws) when: `directory` is not a git repo, git is
 * not installed, the main worktree can't be parsed out of the listing, or
 * the main worktree's HEAD is detached (`git branch --show-current` prints
 * nothing in that case).
 */
export function getMainWorktreeBranch(directory: string): string | null {
  const mainWorktreePath = getMainWorktreePath(directory);
  if (mainWorktreePath === null) {
    return null;
  }

  const branch = runGit(mainWorktreePath, ["branch", "--show-current"]);
  if (branch === null) {
    return null;
  }
  const trimmed = branch.trim();
  return trimmed.length > 0 ? trimmed : null;
}
