/**
 * Receiver-side permission layer for inbound `session_handoff` /
 * `session_notify` (receiver-side handoff policy design: ADR 0009, pending,
 * not yet committed; TODO.md Epic K). Pure decision logic plus a small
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
 * - receiver cell: the TARGET project's `handoff.receive.sameProject|
 *   otherProjects`, read from the HOST-RESOLVED project root (main worktree
 *   of the host-reported directory, `resolveProjectRoot`, the one root rule
 *   for both stages), never from the agent-supplied string. What is gated
 *   before git or realpath runs (see "Known limitations" for what is not):
 *   the directory string (`isSafeLocalAbsolutePath`, settings.ts), every
 *   link on it and its ancestors (`pathLinksAreLocal`: lstat/readlink only,
 *   local targets only), and every ancestor's `.git` entry plus the
 *   `commondir` pointer it leads to (`gitDiscoveryPreflight`); the
 *   git-returned root is gated lexically and by the link scan again before
 *   realpath. Unresolvable root: fail
 *   closed to the stricter of the code default and the GLOBAL receive cell
 *   (`loadGlobalHandoffSettings`), never looser than global, and NO
 *   allowList substitution (pins unknown, `allowListIgnoredNoRoot`).
 *   Order: tighten-only settings merge (settings.ts), then project pin, then
 *   allowList substitution: a sender id in the target's global
 *   `receive.allowList` turns the receiver's otherProjects cell into
 *   `allow` ONLY when no project tier pinned that cell to ask/deny. With a
 *   pin (recorded even when the project value was looser than an effective
 *   `deny` and so not applied) the cell is the stricter of the merged cell
 *   and the pin, so a list hit can never loosen a project's ask/deny.
 *
 * Two stages:
 * - Stage 1 (`resolveStage1ByDirectory`, before `session.create`): only a
 *   directory with a KNOWN binding (recorded from host values) gets a
 *   decision; an unknown directory returns `defer`, never anything looser.
 * - Stage 2 (`resolveStage2ByProjectId`, after `session.create` with the
 *   real `created.projectID`): AUTHORITATIVE, always runs. Tighten-only
 *   versus Stage 1: the stricter decision wins, so a Stage 1 deny can never
 *   become allow.
 *
 * Known limitations (NOT exhaustive: the residuals named here are the ones
 * known so far):
 * - Project ids can be forged or shared (a clone keeps the same id), so
 *   only a GLOBAL `receive.otherProjects: "deny"` with the sender absent
 *   from the GLOBAL allowList is a hard boundary. Project-tier receive rules
 *   are defence in depth.
 * - Settings are cached per directory for the process lifetime
 *   (settings.ts); the binding cache lives as long as the process too.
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
 *   `.json` fallbacks) FOLLOWING links. The host reads the same files for
 *   that directory itself.
 */

import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { getMainWorktreePathHardened } from "./git";
import {
  canonicalPath,
  DEFAULT_HANDOFF_RECEIVE,
  getHandoffProvenance,
  isSafeLocalAbsolutePath,
  loadGlobalHandoffSettings,
  loadSettings,
  pathLinksAreLocal,
  stricterEffect,
  type HandoffEffect,
  type HandoffReceivePin,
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
  /** Host-resolved project root (main worktree), original casing. */
  root: string;
}

const bindings = new Map<string, Binding>();

/** Directory -> project root (main worktree), `null` when unresolvable. */
export type RootResolver = (directory: string) => string | null;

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
 * `null` (unresolvable: rejected path, not a git repo, git missing) means
 * no binding is ever recorded for it and the resolver takes the fail-closed
 * path (stricter of code default and GLOBAL receive policy, no allowList).
 */
export function resolveProjectRoot(directory: string): string | null {
  if (!isSafeLocalAbsolutePath(directory) || !gitDiscoveryPreflight(directory)) {
    return null;
  }
  const main = getMainWorktreePathHardened(directory);
  if (main === null || !isSafeLocalAbsolutePath(main)) {
    return null;
  }
  const resolved = resolve(main);
  return pathLinksAreLocal(resolved) ? resolved : null;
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
  if (!pathLinksAreLocal(directory)) {
    return false;
  }
  const starts = [resolve(directory)];
  try {
    starts.push(realpathSync.native(directory));
  } catch {
    return false;
  }
  const checked = new Set<string>();
  for (const start of starts) {
    let current = start;
    for (;;) {
      const key = process.platform === "win32" ? current.toLowerCase() : current;
      if (!checked.has(key)) {
        checked.add(key);
        if (!dotGitEntryIsLocal(current)) {
          return false;
        }
      }
      const parent = dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
    }
  }
  return true;
}

/** `true` when `<dir>/.git` is absent, a plain directory, or a local gitfile. */
function dotGitEntryIsLocal(dir: string): boolean {
  const entry = join(dir, ".git");
  let stats;
  try {
    stats = lstatSync(entry);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
  if (stats.isSymbolicLink()) {
    return false;
  }
  if (stats.isDirectory()) {
    return commonDirIsLocal(entry);
  }
  if (!stats.isFile()) {
    return false;
  }
  const gitDir = readGitPointer(entry, dir, "gitdir:");
  return gitDir !== null && commonDirIsLocal(gitDir);
}

/**
 * Canonical (realpath, case-folded on Windows) form of a root that already
 * passed `resolveProjectRoot` or the sender's host-resolved root; `null`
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
 * Cache key for a directory: realpath of its project root, lower-cased on
 * Windows. `null` when the root is unresolvable (never bound, so Stage 1
 * always defers for it).
 */
export function bindingKey(directory: string, resolveRoot: RootResolver = resolveProjectRoot): string | null {
  return canonicalRoot(resolveRoot(directory));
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
  resolveRoot: RootResolver = resolveProjectRoot
): void {
  const root = resolveRoot(directory);
  const key = canonicalRoot(root);
  if (root === null || key === null || projectID.length === 0) {
    return;
  }
  bindings.set(key, { projectID, root });
}

/** The bound projectID and root for `directory`, or `undefined`. */
export function lookupBinding(
  directory: string,
  resolveRoot: RootResolver = resolveProjectRoot
): Readonly<Binding> | undefined {
  const key = bindingKey(directory, resolveRoot);
  return key === null ? undefined : bindings.get(key);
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
   * directory of the calling session: `resolveProjectRoot(caller.scope
   * .directory)`. REQUIRED; `null` when unresolvable (not a git repo),
   * which classifies every target as another project.
   */
  root: string | null;
  /** `loadSettings(<sender project root>)`. */
  settings: SessionManagerSettings;
}

/** Injectable I/O, defaults to git + `loadSettings` (override in tests). */
export interface PolicyDeps {
  /** Directory -> project root, `null` when unresolvable (default `resolveProjectRoot`). */
  resolveRoot?: RootResolver;
  /** Receiver settings for a project root (default `loadSettings`). */
  loadReceiverSettings?: (root: string) => SessionManagerSettings;
  /** GLOBAL-only handoff settings for the fail-closed path (default `loadGlobalHandoffSettings`). */
  loadGlobalHandoffSettings?: () => HandoffSettings;
}

/** A full decision for a known target project. */
export interface PolicyDecision {
  decision: Effect;
  stage: 1 | 2;
  sameProject: boolean;
  senderEffect: Effect;
  /** Receiver cell after the pin / allowList step. */
  receiverEffect: Effect;
  /** The sender id is in the receiver's global allowList (informational). */
  allowListHit: boolean;
  /** `true` when a project pin blocked the allowList substitution. */
  allowListBlockedByPin: boolean;
  /**
   * `true` when the allowList hit was ignored because the receiver root is
   * unresolvable (fail-closed policy: project pins unknown, no substitution).
   */
  allowListIgnoredNoRoot: boolean;
  targetProjectID: string;
  /**
   * Root the receiver policy was read from; `null` = fail-closed policy
   * (stricter of code default and GLOBAL receive cell).
   */
  receiverRoot: string | null;
}

/** Stage 1 pass-through for an unknown directory. */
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
  receive: HandoffSettings["receive"];
  /** The strictest ask/deny a project tier pinned `receive.otherProjects` to, or `null`. */
  pinnedOtherProjects: HandoffReceivePin;
}

/**
 * Fail-closed receiver policy for an unresolvable root (or a failing
 * settings load): per cell, the STRICTER of the code default and the
 * GLOBAL-only effective cell, so the result is never looser than the
 * global receive policy. The global allowList is carried for reporting
 * only: without a root the project pins are unknown, so `decide` never
 * substitutes `allow` for a list hit (`allowListIgnoredNoRoot`).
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
    pinnedOtherProjects: null,
    receive: {
      sameProject: stricterEffect(DEFAULT_HANDOFF_RECEIVE.sameProject, global?.sameProject ?? "deny"),
      otherProjects: stricterEffect(DEFAULT_HANDOFF_RECEIVE.otherProjects, global?.otherProjects ?? "deny"),
      allowList: global?.allowList ?? [],
    },
  };
}

function receiverPolicyFor(root: string | null, deps: PolicyDeps): ReceiverPolicy {
  if (root !== null) {
    try {
      const settings = (deps.loadReceiverSettings ?? loadSettings)(root);
      return {
        root,
        receive: settings.handoff.receive,
        pinnedOtherProjects: getHandoffProvenance(settings).receivePinned.otherProjects,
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
  stage: 1 | 2
): PolicyDecision {
  const sameProject = isSameProject(sender, targetProjectID, receiver.root);
  const send = sender.settings.handoff.send;
  const senderEffect = sameProject ? send.sameProject : send.otherProjects;

  let receiverEffect: Effect;
  let allowListHit = false;
  let allowListBlockedByPin = false;
  let allowListIgnoredNoRoot = false;
  if (sameProject) {
    receiverEffect = receiver.receive.sameProject;
  } else {
    receiverEffect = receiver.receive.otherProjects;
    allowListHit = receiver.receive.allowList.includes(sender.projectID);
    if (allowListHit) {
      if (receiver.root === null) {
        // Fail-closed policy: the project pins are unknown, so the list
        // can never substitute `allow`; the cell stays the stricter of the
        // code default and the GLOBAL-only cell.
        allowListIgnoredNoRoot = true;
      } else if (receiver.pinnedOtherProjects === null) {
        receiverEffect = "allow";
      } else {
        // The merged cell is already at least as strict as the pin (a
        // project tier never loosens it); the explicit guard keeps the
        // invariant "never looser than the pin" local to this decision.
        allowListBlockedByPin = true;
        receiverEffect = stricterEffect(receiverEffect, receiver.pinnedOtherProjects);
      }
    }
  }

  return {
    decision: compose(senderEffect, receiverEffect),
    stage,
    sameProject,
    senderEffect,
    receiverEffect,
    allowListHit,
    allowListBlockedByPin,
    allowListIgnoredNoRoot,
    targetProjectID,
    receiverRoot: receiver.root,
  };
}

/**
 * Stage 1, before `session.create`. A directory with a host-recorded
 * binding gets the full decision for that projectID (receiver policy read
 * from the bound, host-resolved root); an unknown one returns `defer`.
 * Never looser than `defer`: Stage 2 still runs and decides.
 */
export function resolveStage1ByDirectory(input: Stage1Input): Stage1Result {
  const binding = lookupBinding(input.targetDirectory, input.resolveRoot ?? resolveProjectRoot);
  if (binding === undefined) {
    return { decision: "defer", stage: 1, reason: "no host-recorded binding for the target directory" };
  }
  return decide(input.sender, binding.projectID, receiverPolicyFor(binding.root, input), 1);
}

/**
 * Stage 2, after `session.create`, with the real `created.projectID`.
 * AUTHORITATIVE: always run it. The receiver root comes from the shared
 * root rule (`resolveProjectRoot`) on the host-reported directory; when it
 * cannot be resolved the fail-closed policy applies (stricter of code
 * default and GLOBAL receive cell). Tighten-only: the stricter of this
 * decision and the Stage 1 decision wins.
 */
export function resolveStage2ByProjectId(input: Stage2Input): Stage2Result {
  const root = (input.resolveRoot ?? resolveProjectRoot)(input.targetDirectory);
  const own = decide(input.sender, input.targetProjectID, receiverPolicyFor(root, input), 2);

  const stage1 = input.stage1;
  const stage1Decision = stage1 === undefined ? null : stage1.decision;
  const decision =
    stage1 === undefined || stage1.decision === "defer" ? own.decision : stricterEffect(own.decision, stage1.decision);
  const bindingMismatch =
    stage1 !== undefined && stage1.decision !== "defer" && stage1.targetProjectID !== input.targetProjectID;

  return { ...own, stage: 2, decision, stage1Decision, bindingMismatch };
}
