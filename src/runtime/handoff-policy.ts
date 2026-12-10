/**
 * Receiver-side permission layer for inbound `session_handoff` /
 * `session_notify` (receiver-side handoff policy design: ADR 0009,
 * docs/adr/0009_project_receive_grants.md). Pure decision logic plus a small
 * process-lifetime directory -> projectID binding cache; the tool wiring
 * (prompts, timeouts, ctx calls) lives in src/plugin/index.ts.
 *
 * Decision = compose(sender cell, receiver cell):
 * - same project = projectID equality (sender projectID === target
 *   projectID) AND a resolvable target root AND the sender's own
 *   host-resolved root (`PolicySender.root`, required) canonically equal to
 *   it; anything else (unknown sender root, unresolvable target root,
 *   different roots) is another project. Never classified by agent-supplied
 *   directory strings. The root check separates directories with a shared
 *   host id ONLY when they do not share a repository: git discovery climbs
 *   to the nearest ancestor repository, so two unrelated non-git
 *   directories below one git ancestor (e.g. a dotfiles repo in the home
 *   directory) resolve to the SAME root and count as one project when the
 *   host also gives them the same id;
 * - sender cell: the SENDER's `handoff.send.sameProject|otherProjects`;
 * - receiver cell: from the TARGET project's merged settings, read from the
 *   HOST-RESOLVED project root (main worktree of the host-reported
 *   directory, `resolvePolicyRoot` / `explainProjectRoot`, the one root
 *   rule for both stages), never from the agent-supplied string. Order
 *   (PLAN assumptions 7, 11, 16): (1) a sender id in the merged
 *   `receive.blockList` (policies, union of every tier) = `deny` before
 *   anything else, no prompt (also under client `--auto`); (2) same project
 *   = the `permissions` value of `receive.sameProject`; another project =
 *   `allow` when the sender id is in the merged `receive.allowList`
 *   (permissions, union; project tiers may grant), else the `permissions`
 *   value of `receive.otherProjects`; (3) the stricter of that and the
 *   combined `policies` floor of the cell when one is set (policy always
 *   wins, an allowList hit never loosens it); (4) `nonGitTargets` below;
 * - NON-GIT FALLBACK: when git finds NO repository and every gate below
 *   passed AND no `.git` entry exists on the directory or an ancestor (a
 *   hostile or broken `.git` still refuses), the canonical directory itself
 *   is the root (kind `directory`; binding-cache key = that canonical
 *   directory). Never for a filesystem root, the home directory
 *   (`os.homedir()`, canonical, case-insensitive on Windows), a missing
 *   path or a file. Applies to the target and to the sender's own root;
 * - `handoff.nonGitTargets` (allow|ask|deny, default deny, grants only from
 *   the admin or global file, project tiers tighten-only; settings.ts): applied ONLY
 *   when the target root is a non-git fallback root AND the target is
 *   another project; the receiver cell is then the stricter of the normal
 *   receiver cell (allowList included) and nonGitTargets, composed with the
 *   sender cell as usual. A handoff within the caller's own non-git
 *   directory is same project and unaffected. What is gated
 *   before git or realpath runs (see "Known limitations" for what is not):
 *   the directory string (`isSafeLocalAbsolutePath`, settings.ts), every
 *   link on it and its ancestors (`pathLinksAreLocal`: lstat/readlink only,
 *   local targets only), and every ancestor's `.git` entry plus the
 *   `commondir` pointer it leads to (`gitDiscoveryPreflight`); the
 *   git-returned root is gated lexically and by the link scan again before
 *   realpath.
 * - Unresolvable root (assumption 12): fail closed to the stricter of the
 *   code default and the effective non-project (admin + global) cell, i.e.
 *   its `permissions` value and `policies` floor (`loadGlobalHandoffSettings`),
 *   never looser than global / admin; the non-project blockList still
 *   applies; NO allowList substitution (`allowListIgnoredNoRoot`).
 *
 * Two stages:
 * - Stage 1 (`resolveStage1ByDirectory`, before `session.create`): a
 *   directory with a KNOWN binding (recorded from host values) gets the
 *   decision for that projectID; an unknown directory gets a pessimistic
 *   PROVISIONAL decision classified by canonical root (own root = same
 *   project, else another project), so a receiver deny is thrown before
 *   any session exists.
 * - Stage 2 (`resolveStage2ByProjectId`, after `session.create` with the
 *   real `created.projectID`): AUTHORITATIVE, always runs. Tighten-only
 *   versus Stage 1: the stricter decision wins, so a Stage 1 deny can never
 *   become allow.
 *
 * Known limitations (NOT exhaustive: the residuals named here are the ones
 * known so far):
 * - Project ids can be forged or shared (a clone keeps the same id), and a
 *   committed project file can self-grant (receive cells, allowList;
 *   assumption 9). Hard boundaries are a global or admin `policies` floor
 *   and the blockList; project-tier receive rules are not.
 * - Settings are cached per directory and rebuilt when a tier file's
 *   mtime/size/existence changes (settings.ts); a rewrite that preserves
 *   both mtimeMs and size keeps the cached policy until restart. The
 *   binding cache lives as long as the process.
 * - KNOWN, ACCEPTED: the host project id of a non-git directory is
 *   UNVERIFIED on 2.0.32 (it may be one shared id for every non-git
 *   directory). Same project therefore still needs projectID equality AND
 *   equal canonical roots; two different non-git directories are always
 *   another project. Without git, a directory that merely looks like a
 *   bare repository (git missing or failing) falls back to a `directory`
 *   root (only `.git` entries are checked).
 * - KNOWN, ACCEPTED: repository-controlled paths that git itself
 *   dereferences while running `git worktree list --porcelain` are NOT
 *   gated, because closing them would mean not using git: `include.path` /
 *   `includeIf` in the repository config, `core.worktree`, the `gitdir`
 *   file of each `<common dir>/worktrees/<name>` entry (git stats each
 *   listed worktree), and a directory that looks like a bare repository (git then
 *   reads its config). A hostile repository can point those at a UNC path
 *   (on Windows: an SMB connection, NTLM hash leak). Mitigations kept: the
 *   pre-flight above (directory links, `.git` gitfile, `commondir`), the
 *   hardened git flags (`core.fsmonitor=false`, `core.hooksPath=<null
 *   device>`, no optional locks, no prompts, inherited `GIT_DIR` &co
 *   dropped, argv without shell), and the host already runs git in project
 *   directories itself. The pre-flight is a check-then-use: a file swapped
 *   between the check and the git run is not caught.
 * - KNOWN, ACCEPTED: link-valued files INSIDE the git dir are not
 *   inspected by the pre-flight (only `.git` and `commondir` are): a
 *   symlink/junction `config`, `HEAD`, `packed-refs` or `refs/*` entry is
 *   followed by git itself.
 * - KNOWN, ACCEPTED: a mapped network drive or a `subst` drive letter
 *   (`Z:\...`) passes the lexical gate `isSafeLocalAbsolutePath` as a
 *   drive-letter path although it reaches a network share.
 * - KNOWN, ACCEPTED (small residual): `loadSettings(<target root>)` reads
 *   `<root>/opencode.jsonc` and `<root>/.opencode/opencode.jsonc` (or the
 *   `.json` fallbacks) FOLLOWING links. It runs at Stage 2 AND, since the
 *   provisional Stage 1, BEFORE `ctx.session.create` on a root resolved
 *   from the AGENT-SUPPLIED directory (a git root or the non-git
 *   fallback root): its stat (`tierFingerprint`) and read follow a
 *   symlinked `<root>/opencode.jsonc` or `<root>/.opencode`, which may
 *   point at a UNC path (an SMB connection on Windows). Only the root
 *   itself passed the link scan, not those entries. The host reads the
 *   same files for that directory itself.
 */

import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { getMainWorktreePathHardened } from "./git";
import {
  canonicalPath,
  DEFAULT_HANDOFF_NON_GIT_TARGETS,
  DEFAULT_HANDOFF_RECEIVE,
  getHandoffProvenance,
  isSafeLocalAbsolutePath,
  loadGlobalHandoffSettings,
  loadSettings,
  pathLinksAreLocal,
  stricterEffect,
  type HandoffEffect,
  type HandoffReceiveLayers,
  type HandoffSettings,
  type SessionManagerSettings,
} from "./settings";

export type Effect = HandoffEffect;

/** deny wins; else ask when either side asks; else allow. Pure. */
export function compose(sender: Effect, receiver: Effect): Effect {
  if (sender === "deny" || receiver === "deny") {
    return "deny";
  }
  if (sender === "ask" || receiver === "ask") {
    return "ask";
  }
  return "allow";
}

/** sha256 hex digest of the prompt text (UTF-8). Pure. */
export function promptDigest(prompt: string): string {
  return createHash("sha256").update(prompt, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// Directory -> projectID binding cache
// ---------------------------------------------------------------------------

interface Binding {
  projectID: string;
  /** Host-resolved project root (main worktree or non-git fallback), original casing. */
  root: string;
}

/** A binding plus the kind of its root (internal: `lookupBinding` returns the plain `Binding`). */
interface BindingEntry extends Binding {
  kind: RootKind;
}

const bindings = new Map<string, BindingEntry>();

/**
 * Kind of a resolved project root: `git` = the main worktree of the
 * directory's repository; `directory` = the NON-GIT FALLBACK (no repository
 * found, every gate passed): the canonical directory itself.
 */
export type RootKind = "git" | "directory";

/** A resolved project root and its kind. */
export interface ProjectRoot {
  root: string;
  kind: RootKind;
}

/**
 * Directory -> project root, `null` when unresolvable. A plain string is a
 * `git` root (kept so injected test resolvers stay valid); the default
 * resolver (`resolvePolicyRoot`) returns a `ProjectRoot`.
 */
export type RootResolver = (directory: string) => string | ProjectRoot | null;

function toProjectRoot(value: string | ProjectRoot | null): ProjectRoot | null {
  if (value === null) {
    return null;
  }
  return typeof value === "string" ? { root: value, kind: "git" } : value;
}

/** `explainProjectRoot` result: the root, or the name of the gate that refused. */
export type ProjectRootResolution = { ok: true; root: ProjectRoot } | { ok: false; gate: string };

function refuseRoot(gate: string): ProjectRootResolution {
  return { ok: false, gate };
}

/**
 * The policy root rule with the NON-GIT FALLBACK, and the gate that refused
 * when there is no root. Order (each step runs only when the earlier ones
 * passed; none follows a link before the link scan accepted it):
 * 1. lexical gate `isSafeLocalAbsolutePath` (no I/O, no git);
 * 2. `gitDiscoveryPreflight` (links, `.git` gitfiles, `commondir`; a
 *    missing path fails here, its realpath throws);
 * 3. hardened git (`getMainWorktreePathHardened`); a returned main worktree
 *    must pass the lexical gate and the link scan again: `git` root;
 * 4. git found NO repository: when the pre-flight saw ANY `.git` entry on
 *    the directory or an ancestor, refuse (git unavailable, timed out, or a
 *    broken/untrusted repository: never fall back past a `.git`);
 * 5. otherwise the canonical directory itself (`directory` root), unless it
 *    is not an existing directory, its realpath fails the lexical gate or
 *    the link scan (a mapped drive realpath'd to UNC), it is a filesystem
 *    root, or it is the user's home directory (`os.homedir()`, canonical,
 *    case-insensitive on Windows).
 */
export function explainProjectRoot(directory: string): ProjectRootResolution {
  if (!isSafeLocalAbsolutePath(directory)) {
    return refuseRoot("not a safe local absolute path (UNC, device, NT-namespace, relative or empty paths are refused)");
  }
  const preflight = runGitDiscoveryPreflight(directory);
  if (!preflight.ok) {
    return refuseRoot(
      "the git discovery pre-flight failed (missing path, a non-local, dangling or looping link, or an unsafe .git entry or commondir pointer on the way)"
    );
  }
  const main = getMainWorktreePathHardened(directory);
  if (main !== null) {
    if (!isSafeLocalAbsolutePath(main)) {
      return refuseRoot("the repository's main worktree path is not a safe local absolute path");
    }
    const resolved = resolve(main);
    if (!pathLinksAreLocal(resolved)) {
      return refuseRoot("the repository's main worktree path has a non-local or broken link");
    }
    return { ok: true, root: { root: resolved, kind: "git" } };
  }
  if (preflight.sawDotGit) {
    return refuseRoot(
      "a .git entry exists on the way but git could not resolve the repository (git unavailable, timed out, or a broken or untrusted repository)"
    );
  }
  return directoryFallbackRoot(directory);
}

/** Step 5 of `explainProjectRoot`: the non-git fallback root, or the refusing gate. */
function directoryFallbackRoot(directory: string): ProjectRootResolution {
  let real: string;
  try {
    real = realpathSync.native(directory);
    if (!statSync(real).isDirectory()) {
      return refuseRoot("not an existing directory");
    }
  } catch {
    return refuseRoot("not an existing directory");
  }
  if (!isSafeLocalAbsolutePath(real) || !pathLinksAreLocal(real)) {
    return refuseRoot("its canonical path is not a safe local absolute path");
  }
  if (dirname(real) === real) {
    return refuseRoot("a filesystem root (no git repository)");
  }
  let home: string;
  try {
    home = canonicalPath(homedir());
  } catch {
    return refuseRoot("the home directory could not be determined (no git repository)");
  }
  if (canonicalPath(real) === home) {
    return refuseRoot("the user's home directory (no git repository)");
  }
  return { ok: true, root: { root: real, kind: "directory" } };
}

/**
 * Default `RootResolver` of the policy: `explainProjectRoot` without the
 * reason (`git` root, non-git `directory` fallback root, or `null`).
 */
export function resolvePolicyRoot(directory: string): ProjectRoot | null {
  const result = explainProjectRoot(directory);
  return result.ok ? result.root : null;
}

/**
 * THE root rule, shared by the binding cache, Stage 1 and Stage 2: the
 * directory's repository main worktree, resolved. Before git runs the
 * directory must pass the strict lexical gate `isSafeLocalAbsolutePath`
 * (drive-letter absolute on Windows, single-`/` absolute elsewhere; UNC,
 * `\\?\`, `\\.\`, `\??\`, `/??/`, relative, empty, NUL, leading `-` all
 * rejected) and `gitDiscoveryPreflight` (links, `.git` gitfiles,
 * `commondir`; no git process). The git-returned worktree path must pass
 * the lexical gate and the link scan (`pathLinksAreLocal`) before it is
 * returned or canonicalised. Repository config git reads itself is not
 * gated (header, Known limitations). Git runs through
 * the hardened invocation (`getMainWorktreePathHardened`: no hooks, no
 * fsmonitor, no optional locks, no prompts, inherited GIT_DIR & co dropped;
 * normal discovery, so a repo subdirectory, the repo root and a linked
 * worktree all resolve to the same main worktree).
 * `null` (unresolvable: rejected path, not a git repo, git missing).
 * GIT ONLY: no non-git fallback. The policy itself (binding cache, Stage 1,
 * Stage 2, `PolicySender.root`) uses `resolvePolicyRoot`, which adds the
 * non-git `directory` fallback (`explainProjectRoot`); an unresolvable
 * policy root means no binding is ever recorded and the resolver takes the
 * fail-closed path (stricter of code default and admin / global receive
 * policy, blockList kept, no allowList).
 */
export function resolveProjectRoot(directory: string): string | null {
  const result = explainProjectRoot(directory);
  return result.ok && result.root.kind === "git" ? result.root.root : null;
}

/** Size cap for a `.git` gitfile or a `commondir` file read by the pre-flight. */
const GIT_POINTER_FILE_MAX_BYTES = 4096;

/**
 * Parse a git pointer file (`.git` gitfile: `gitdir: <path>`; `commondir`:
 * `<path>`) and return its target resolved against `baseDir`, or `null`
 * (fail closed) when the file is too large, not text, unparsable, or its
 * target is not a local path. The RAW value is gated before `resolve`: an
 * absolute or root-relative value (`\\host\share`, `\??\C:\x`, `\x`, `C:x`)
 * must itself pass `isSafeLocalAbsolutePath`, since `resolve` would turn a
 * root-relative `\??\...` into an innocent-looking `C:\??\...`. Every link
 * on the resolved target must be local (`pathLinksAreLocal`).
 */
function readGitPointer(file: string, baseDir: string, prefix: string): string | null {
  let content: string;
  try {
    const stats = lstatSync(file);
    if (!stats.isFile() || stats.size > GIT_POINTER_FILE_MAX_BYTES) {
      return null;
    }
    content = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  if (content.includes("\0")) {
    return null;
  }
  const firstLine = content.split(/\r?\n/, 1)[0] ?? "";
  if (!firstLine.startsWith(prefix)) {
    return null;
  }
  const raw = firstLine.slice(prefix.length).trim();
  if (raw.length === 0) {
    return null;
  }
  const rooted = isAbsolute(raw) || /^[\\/]/.test(raw) || /^[A-Za-z]:/.test(raw);
  if (rooted && !isSafeLocalAbsolutePath(raw)) {
    return null;
  }
  const target = resolve(baseDir, raw);
  return pathLinksAreLocal(target) ? target : null;
}

/**
 * `true` when the optional `<gitDir>/commondir` pointer is absent or local.
 * A symlink/junction `commondir`, an unreadable or unparsable one, or one
 * pointing to a remote/device path fails closed.
 */
function commonDirIsLocal(gitDir: string): boolean {
  const file = join(gitDir, "commondir");
  try {
    lstatSync(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
  return readGitPointer(file, gitDir, "") !== null;
}

/**
 * Pre-flight BEFORE git runs on an agent/host-supplied directory (no git
 * process, `lstat`/`readlink`/small reads only, no `realpath` until the
 * link scan passed). Fail closed (`false`) when:
 * - the directory, or any ancestor, is a link whose target (recursively) is
 *   remote, device, dangling or looping (`pathLinksAreLocal`);
 * - on ANY ancestor of the directory (its lexical form and, once the links
 *   are known to be local, its realpath form; git discovery climbs every
 *   level whose `.git` is not a valid repository) a `.git` entry is a
 *   symlink/junction, cannot be inspected, or is a gitfile that is
 *   oversized, unparsable, or whose `gitdir:` target is not local;
 * - the `commondir` pointer inside a found git dir (the `.git` directory or
 *   the gitfile's target) is a link, unparsable, or not local.
 * Checking every ancestor (not only the nearest `.git`) is deliberately
 * stricter than git itself: an ancestor that is a hostile gitfile fails
 * closed even when a nearer valid repository would have stopped git.
 * Exported for tests.
 */
export function gitDiscoveryPreflight(directory: string): boolean {
  return runGitDiscoveryPreflight(directory).ok;
}

/**
 * `gitDiscoveryPreflight` plus `sawDotGit`: `true` when ANY checked level
 * had a `.git` entry (directory, gitfile, or anything else). The non-git
 * fallback (`explainProjectRoot`) is only allowed when it is `false`.
 */
function runGitDiscoveryPreflight(directory: string): { ok: boolean; sawDotGit: boolean } {
  if (!pathLinksAreLocal(directory)) {
    return { ok: false, sawDotGit: false };
  }
  const starts = [resolve(directory)];
  try {
    starts.push(realpathSync.native(directory));
  } catch {
    return { ok: false, sawDotGit: false };
  }
  let sawDotGit = false;
  const checked = new Set<string>();
  for (const start of starts) {
    let current = start;
    for (;;) {
      const key = process.platform === "win32" ? current.toLowerCase() : current;
      if (!checked.has(key)) {
        checked.add(key);
        const entry = dotGitEntryState(current);
        if (entry === "unsafe") {
          return { ok: false, sawDotGit: true };
        }
        if (entry === "local") {
          sawDotGit = true;
        }
      }
      const parent = dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
    }
  }
  return { ok: true, sawDotGit };
}

/**
 * `absent` when `<dir>/.git` does not exist; `local` when it is a plain
 * directory or a local gitfile (with a local `commondir`); `unsafe`
 * otherwise (link, special file, uninspectable, non-local pointer).
 */
function dotGitEntryState(dir: string): "absent" | "local" | "unsafe" {
  const entry = join(dir, ".git");
  let stats;
  try {
    stats = lstatSync(entry);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "unsafe";
  }
  if (stats.isSymbolicLink()) {
    return "unsafe";
  }
  if (stats.isDirectory()) {
    return commonDirIsLocal(entry) ? "local" : "unsafe";
  }
  if (!stats.isFile()) {
    return "unsafe";
  }
  const gitDir = readGitPointer(entry, dir, "gitdir:");
  return gitDir !== null && commonDirIsLocal(gitDir) ? "local" : "unsafe";
}

/**
 * Canonical (realpath, case-folded on Windows) form of a root that already
 * passed `resolvePolicyRoot` or the sender's host-resolved root; `null`
 * when the string fails the lexical gate or the link scan
 * (`pathLinksAreLocal`, lstat/readlink only) before realpath runs.
 */
function canonicalRoot(root: string | null): string | null {
  if (root === null || !pathLinksAreLocal(root)) {
    return null;
  }
  return canonicalPath(root);
}

/**
 * Cache key for a directory: realpath of its project root (for a non-git
 * fallback root: the canonical directory itself), lower-cased on Windows.
 * `null` when the root is unresolvable (never bound, so Stage 1 always
 * takes the provisional, fail-closed path for it).
 */
export function bindingKey(directory: string, resolveRoot: RootResolver = resolvePolicyRoot): string | null {
  return canonicalRoot(toProjectRoot(resolveRoot(directory))?.root ?? null);
}

/**
 * Bind `directory` to `projectID`. HOST-AUTHORITATIVE VALUES ONLY: call it
 * with a directory and projectID taken from `ctx.session.create` /
 * `ctx.session.get` results (or the caller's own resolved scope), never
 * with an agent-supplied directory paired with an agent-supplied or guessed
 * id. A later host value for the same directory replaces the earlier one.
 * A directory with an unresolvable root is not bound.
 */
export function recordBinding(
  directory: string,
  projectID: string,
  resolveRoot: RootResolver = resolvePolicyRoot
): void {
  const resolved = toProjectRoot(resolveRoot(directory));
  const key = canonicalRoot(resolved?.root ?? null);
  if (resolved === null || key === null || projectID.length === 0) {
    return;
  }
  bindings.set(key, { projectID, root: resolved.root, kind: resolved.kind });
}

function lookupBindingEntry(directory: string, resolveRoot: RootResolver): Readonly<BindingEntry> | undefined {
  const key = bindingKey(directory, resolveRoot);
  return key === null ? undefined : bindings.get(key);
}

/** The bound projectID and root for `directory`, or `undefined`. */
export function lookupBinding(
  directory: string,
  resolveRoot: RootResolver = resolvePolicyRoot
): Readonly<Binding> | undefined {
  const entry = lookupBindingEntry(directory, resolveRoot);
  return entry === undefined ? undefined : { projectID: entry.projectID, root: entry.root };
}

/** Test helper: clear the binding cache. */
export function resetBindingCache(): void {
  bindings.clear();
}

// ---------------------------------------------------------------------------
// Resolver
// ---------------------------------------------------------------------------

/** The calling side: its own (host-resolved) projectID, root and settings. */
export interface PolicySender {
  projectID: string;
  /**
   * The sender's own project root from the SAME root rule on the HOST
   * directory of the calling session: `resolvePolicyRoot(caller.scope
   * .directory)?.root` (a git root, or the non-git `directory` fallback
   * root). REQUIRED; `null` when unresolvable (a refused gate), which
   * classifies every target as another project.
   */
  root: string | null;
  /** `loadSettings(<sender project root>)`. */
  settings: SessionManagerSettings;
}

/** Injectable I/O, defaults to git + `loadSettings` (override in tests). */
export interface PolicyDeps {
  /** Directory -> project root, `null` when unresolvable (default `resolvePolicyRoot`). */
  resolveRoot?: RootResolver;
  /** Receiver settings for a project root (default `loadSettings`). */
  loadReceiverSettings?: (root: string) => SessionManagerSettings;
  /** Non-project (admin + global) handoff settings for the fail-closed path (default `loadGlobalHandoffSettings`). */
  loadGlobalHandoffSettings?: () => HandoffSettings;
}

/** A full decision for a known target project. */
export interface PolicyDecision {
  decision: Effect;
  stage: 1 | 2;
  sameProject: boolean;
  senderEffect: Effect;
  /** Receiver cell after the blockList, allowList, policies and nonGitTargets steps. */
  receiverEffect: Effect;
  /**
   * The sender id is in the receiver's merged `receive.blockList`: the
   * receiver cell is `deny` before any other rule, no prompt.
   */
  blockListHit: boolean;
  /**
   * The sender id is in the receiver's merged `receive.allowList` (another
   * project only; checked only without a blockList hit).
   */
  allowListHit: boolean;
  /**
   * Kept name (the project pin is gone): `true` when an allowList hit was
   * overridden by a set `policies` floor (`ask` / `deny`, policy always wins).
   */
  allowListBlockedByPin: boolean;
  /**
   * `true` when the allowList hit was ignored because the receiver root is
   * unresolvable (fail-closed policy, no allowList substitution).
   */
  allowListIgnoredNoRoot: boolean;
  /** The combined `policies` floor of the applied receive cell; `null` = unset (or fail-closed: already folded in). */
  policyEffect: Effect | null;
  /**
   * `true` when the target is another project AND its root is a non-git
   * `directory` fallback root: `receiverEffect` then includes
   * `handoff.nonGitTargets` (stricter of the two).
   */
  nonGitTarget: boolean;
  /** The receiver's effective `handoff.nonGitTargets` when `nonGitTarget`, else `null`. */
  nonGitTargetsEffect: Effect | null;
  targetProjectID: string;
  /**
   * Root the receiver policy was read from; `null` = fail-closed policy
   * (stricter of code default and admin / global receive cell).
   */
  receiverRoot: string | null;
  /**
   * Stage 1 only: `true` when the target directory had NO host-recorded
   * binding, so the projectID is unknown and the decision is provisional
   * (classified by canonical root, `targetProjectID` is a placeholder).
   * Never used for a pre-create prompt; Stage 2 stays authoritative.
   */
  provisional?: true;
}

/** Placeholder `targetProjectID` of a provisional other-project Stage 1 decision. */
export const UNBOUND_PROJECT_ID = "(unbound)";

/**
 * Stage 1 pass-through. No longer produced by `resolveStage1ByDirectory`
 * (an unknown directory now gets a provisional decision); kept so a caller
 * may still pass "no Stage 1 constraint" to Stage 2.
 */
export interface PolicyDefer {
  decision: "defer";
  stage: 1;
  reason: string;
}

export type Stage1Result = PolicyDecision | PolicyDefer;

export interface Stage2Result extends PolicyDecision {
  stage: 2;
  /** The Stage 1 decision that was folded in (stricter wins), if any. */
  stage1Decision: Effect | "defer" | null;
  /** Stage 1 used a binding whose projectID differs from `created.projectID`. */
  bindingMismatch: boolean;
}

export interface Stage1Input extends PolicyDeps {
  sender: PolicySender;
  /** Target directory as requested (agent-supplied): ONLY a cache key. */
  targetDirectory: string;
}

export interface Stage2Input extends PolicyDeps {
  sender: PolicySender;
  /** From the host: `created.projectID`. */
  targetProjectID: string;
  /** From the host: the created session's directory (never the agent string). */
  targetDirectory: string;
  /** Stage 1 result, when it ran. */
  stage1?: Stage1Result;
}

/** The receiver side as the resolver sees it. */
interface ReceiverPolicy {
  /** Root the policy was read from; `null` = fail-closed policy. */
  root: string | null;
  /** Kind of `root`; `null` with the fail-closed policy. */
  kind: RootKind | null;
  /** The receiver's effective `handoff.nonGitTargets` (applied only to a non-git other-project target). */
  nonGitTargets: Effect;
  /** The two sides of the receive cells: `permissions` value and `policies` floor (`null` = unset). */
  layers: HandoffReceiveLayers;
  /** Merged `receive.allowList` (permissions, union); ignored by the fail-closed policy. */
  allowList: readonly string[];
  /** Merged `receive.blockList` (policies, union over every tier). */
  blockList: readonly string[];
}

/**
 * Fail-closed receiver policy for an unresolvable root (or a failing
 * settings load), assumption 12: per cell, the STRICTER of the code default
 * and the effective non-project (admin + global) cell, which is itself the
 * stricter of their `permissions` value and `policies` floor; so the result
 * is never looser than global / admin. The non-project blockList still
 * applies. The allowList is carried for reporting only: `decide` never
 * substitutes `allow` for a list hit without a root
 * (`allowListIgnoredNoRoot`). A failing global load: code defaults, `deny`.
 */
function failClosedReceiverPolicy(deps: PolicyDeps): ReceiverPolicy {
  let global: HandoffSettings["receive"] | null = null;
  try {
    global = (deps.loadGlobalHandoffSettings ?? loadGlobalHandoffSettings)().receive;
  } catch {
    // Code defaults only.
  }
  return {
    root: null,
    kind: null,
    nonGitTargets: "deny",
    layers: {
      permissions: {
        sameProject: stricterEffect(DEFAULT_HANDOFF_RECEIVE.sameProject, global?.sameProject ?? "deny"),
        otherProjects: stricterEffect(DEFAULT_HANDOFF_RECEIVE.otherProjects, global?.otherProjects ?? "deny"),
      },
      policies: { sameProject: null, otherProjects: null },
    },
    allowList: global?.allowList ?? [],
    blockList: global?.blockList ?? [],
  };
}

function receiverPolicyFor(root: ProjectRoot | null, deps: PolicyDeps): ReceiverPolicy {
  if (root !== null) {
    try {
      const settings = (deps.loadReceiverSettings ?? loadSettings)(root.root);
      return {
        root: root.root,
        kind: root.kind,
        // A hand-built settings object (tests) may lack these keys: code defaults.
        nonGitTargets: settings.handoff.nonGitTargets ?? DEFAULT_HANDOFF_NON_GIT_TARGETS,
        layers: getHandoffProvenance(settings).receive,
        allowList: settings.handoff.receive.allowList ?? [],
        blockList: settings.handoff.receive.blockList ?? [],
      };
    } catch {
      // Fall through to the fail-closed policy.
    }
  }
  return failClosedReceiverPolicy(deps);
}

/**
 * Same project = projectID equality AND a resolvable target root AND the
 * sender's own host-resolved root canonically equal to it (case-folded on
 * Windows). A host that hands every non-git directory one shared projectID
 * would otherwise make unrelated directories "same project" (allow/allow,
 * unprompted); an unknown sender root or receiver root is another project.
 */
function isSameProject(sender: PolicySender, targetProjectID: string, receiverRoot: string | null): boolean {
  if (sender.projectID !== targetProjectID || receiverRoot === null) {
    return false;
  }
  const senderRoot = canonicalRoot(sender.root);
  const targetRoot = canonicalRoot(receiverRoot);
  return senderRoot !== null && targetRoot !== null && senderRoot === targetRoot;
}

/** The composed decision for a target project and its receiver policy. */
function decide(
  sender: PolicySender,
  targetProjectID: string,
  receiver: ReceiverPolicy,
  stage: 1 | 2,
  /** Provisional Stage 1 only: the classification by canonical root (projectID unknown). */
  sameProjectByRoot?: boolean
): PolicyDecision {
  const sameProject = sameProjectByRoot ?? isSameProject(sender, targetProjectID, receiver.root);
  const send = sender.settings.handoff.send;
  const senderEffect = sameProject ? send.sameProject : send.otherProjects;

  // Assumption 7 / 11: a blockList hit is an absolute deny before any other
  // rule (same project included, fail-closed policy included); a deny is
  // thrown before any prompt, so client `--auto` cannot turn it into allow.
  const blockListHit = receiver.blockList.includes(sender.projectID);
  const cell = sameProject ? "sameProject" : "otherProjects";
  const policyEffect = receiver.layers.policies[cell];

  let receiverEffect: Effect;
  let allowListHit = false;
  let allowListBlockedByPin = false;
  let allowListIgnoredNoRoot = false;
  if (blockListHit) {
    receiverEffect = "deny";
  } else {
    // Permissions side: the cell, or `allow` for an allowList hit of
    // another project (only with a resolved root, assumption 12).
    receiverEffect = receiver.layers.permissions[cell];
    if (!sameProject) {
      allowListHit = receiver.allowList.includes(sender.projectID);
      if (allowListHit) {
        if (receiver.root === null) {
          allowListIgnoredNoRoot = true;
        } else {
          receiverEffect = "allow";
        }
      }
    }
    // Policies side (assumption 16): a set policy is a floor that nothing
    // loosens, an allowList hit included.
    if (policyEffect !== null) {
      const floored = stricterEffect(receiverEffect, policyEffect);
      // Kept name: `true` when the policies floor overrode an allowList hit.
      allowListBlockedByPin = allowListHit && !allowListIgnoredNoRoot && floored !== "allow";
      receiverEffect = floored;
    }
  }

  // A non-git fallback root of ANOTHER project: the receiver cell is the
  // stricter of the cell above (allowList included) and nonGitTargets.
  // Same project (the caller's own directory) is unaffected.
  const nonGitTarget = !sameProject && receiver.kind === "directory";
  if (nonGitTarget) {
    receiverEffect = stricterEffect(receiverEffect, receiver.nonGitTargets);
  }

  return {
    decision: compose(senderEffect, receiverEffect),
    stage,
    sameProject,
    senderEffect,
    receiverEffect,
    blockListHit,
    allowListHit,
    allowListBlockedByPin,
    allowListIgnoredNoRoot,
    policyEffect,
    nonGitTarget,
    nonGitTargetsEffect: nonGitTarget ? receiver.nonGitTargets : null,
    targetProjectID,
    receiverRoot: receiver.root,
  };
}

/**
 * Stage 1, before `session.create`. A directory with a host-recorded
 * binding gets the full decision for that projectID (receiver policy read
 * from the bound, host-resolved root).
 *
 * A directory WITHOUT a binding gets a PESSIMISTIC provisional decision
 * (`provisional: true`), so a receiver deny is thrown before anything is
 * created:
 * - classification by canonical root: the target root (shared root rule)
 *   canonically equal to the sender's own root = same project (presumed
 *   `targetProjectID` = the sender's id); anything else, including an
 *   unknown sender or target root, = another project
 *   (`targetProjectID` = `UNBOUND_PROJECT_ID`);
 * - receiver cell from `receiverPolicyFor(<target root>)`: the merged
 *   settings of the target root (blockList, permissions / allowList,
 *   policies floor; header), or the fail-closed policy (stricter of code
 *   default and admin / global cell, blockList kept, no allowList
 *   substitution) when the root is unresolvable or its settings cannot be
 *   read; composed with the sender cell.
 * Stage 2 still runs and is authoritative (tighten-only versus this one).
 */
export function resolveStage1ByDirectory(input: Stage1Input): Stage1Result {
  const resolveRoot = input.resolveRoot ?? resolvePolicyRoot;
  const binding = lookupBindingEntry(input.targetDirectory, resolveRoot);
  if (binding !== undefined) {
    return decide(input.sender, binding.projectID, receiverPolicyFor({ root: binding.root, kind: binding.kind }, input), 1);
  }

  let targetRoot: ProjectRoot | null;
  try {
    targetRoot = toProjectRoot(resolveRoot(input.targetDirectory));
  } catch {
    targetRoot = null;
  }
  const receiver = receiverPolicyFor(targetRoot, input);
  const senderKey = canonicalRoot(input.sender.root);
  const sameProject = receiver.root !== null && senderKey !== null && senderKey === canonicalRoot(receiver.root);
  const targetProjectID = sameProject ? input.sender.projectID : UNBOUND_PROJECT_ID;
  return { ...decide(input.sender, targetProjectID, receiver, 1, sameProject), provisional: true };
}

/**
 * Stage 2, after `session.create`, with the real `created.projectID`.
 * AUTHORITATIVE: always run it. The receiver root comes from the shared
 * root rule (`resolvePolicyRoot`, non-git fallback included, so
 * `handoff.nonGitTargets` applies to a non-git other-project target here
 * exactly as at Stage 1) on the host-reported directory; when it
 * cannot be resolved the fail-closed policy applies (stricter of code
 * default and admin / global receive cell). Tighten-only: the stricter of this
 * decision and the Stage 1 decision wins.
 */
export function resolveStage2ByProjectId(input: Stage2Input): Stage2Result {
  const root = toProjectRoot((input.resolveRoot ?? resolvePolicyRoot)(input.targetDirectory));
  const own = decide(input.sender, input.targetProjectID, receiverPolicyFor(root, input), 2);

  const stage1 = input.stage1;
  const stage1Decision = stage1 === undefined ? null : stage1.decision;
  const decision =
    stage1 === undefined || stage1.decision === "defer" ? own.decision : stricterEffect(own.decision, stage1.decision);
  // A provisional Stage 1 had no projectID to compare: never a mismatch
  // (its decision still tightens Stage 2 above).
  const bindingMismatch =
    stage1 !== undefined &&
    stage1.decision !== "defer" &&
    stage1.provisional !== true &&
    stage1.targetProjectID !== input.targetProjectID;

  return { ...own, stage: 2, decision, stage1Decision, bindingMismatch };
}
