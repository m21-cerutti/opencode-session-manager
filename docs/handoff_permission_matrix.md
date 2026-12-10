# Handoff and notify permission matrix

How `session_handoff` and `session_notify` decide whether a session may be created in, or a prompt sent to, another project. This is the reference for the receiver-side policy. The overview, the `permissions` / `policies` rules and the known limitations are in [README.md, Security](../README.md#security); the design record is [ADR 0009](adr/0009_project_receive_grants.md) (Proposed).

Sources (re-read for this document): `src/runtime/settings.ts` (header comments, schema, merge functions), `src/runtime/handoff-policy.ts` (`compose`, `decide`, `failClosedReceiverPolicy`, `explainProjectRoot`, `resolveStage1ByDirectory`, `resolveStage2ByProjectId`), `src/plugin/index.ts` (`session_handoff`, `session_notify`, `boundedAsk`, `auditPolicy`).

Everything that needs a live OpenCode V2 host is **UNVERIFIED**: this was written and tested offline against a fake plugin context only.

## The 3x3 matrix

The decision is the sender cell composed with the receiver cell. Rule: **`deny` wins; else `ask` if either side asks; else `allow`.**

| Sender cell \ Receiver cell | `allow` | `ask` | `deny` |
|---|---|---|---|
| `allow` | allow | ask | deny |
| `ask` | ask | ask | deny |
| `deny` | deny | deny | deny |

- **Sender cell:** the sender's effective `handoff.send.sameProject` when the target is the caller's own project, else `handoff.send.otherProjects`. Defaults: `allow` and `deny` (BREAKING: `otherProjects` was `ask`). "Effective" means the stricter of the sender's `permissions` value and its combined `policies` value.
- **Receiver cell:** the target project's effective `handoff.receive.sameProject` or `handoff.receive.otherProjects`, built by the [receiver steps](#receiver-cell-steps-decide) below. Defaults: `allow` and `deny`. It is read from the target's merged settings (admin, global and the target's project files) at the **host-resolved project root** of the target, never from the directory string the agent passed.
- **Result `ask`:** one permission prompt on the **sender** session. There is no prompt on the receiver and no client attached to the target.
- **Result `deny`:** an error. For `session_handoff` at Stage 1 nothing is created; at Stage 2 the created session is removed again. For `session_notify` the error is thrown before the mandatory `ctx.permission.assert`.

With the defaults:

| Case | Sender cell | Receiver cell | Decision |
|---|---|---|---|
| Same project | `allow` | `allow` | allow (no policy prompt) |
| Another project | `deny` | `deny` | deny (a cross-project handoff needs a grant on **both** sides) |

### Same project

"Same project" is true only when **all three** hold: the project ids are equal, the target root resolves, and the sender's own host-resolved root is canonically equal to the target root. An unknown sender root, an unresolvable target root or different roots mean another project.

### Receiver cell steps (`decide()`)

Applied in this order (`decide` in `src/runtime/handoff-policy.ts`):

1. **blockList.** The sender's project id is in the target's merged `handoff.receive.blockList` (`policies`, unioned over every tier): the receiver cell is `deny` before any other rule. Applies to the same project and to the fail-closed policy too. No prompt, so also not under client `--auto`.
2. **Same project:** the `permissions` value of `receive.sameProject`. **Another project:** `allow` when the sender's project id is in the target's merged `handoff.receive.allowList` (`permissions`, unioned over every tier, a project file included) and the target root resolved; else the `permissions` value of `receive.otherProjects`.
3. **Policies floor.** When a `policies` value is set for that cell (any tier, combined stricter-wins), the cell becomes the stricter of step 2 and that value. An allowList hit never loosens it (**policy always wins**): a `deny` policy plus a listed sender is `deny`, an `ask` policy plus a listed sender is `ask`. The result records this as `allowListBlockedByPin` (the name is kept from the removed pin rule).
4. **nonGitTargets.** For **another** project whose root is a [directory without git](#directories-without-git): the cell becomes the stricter of step 3 and `handoff.nonGitTargets` (default `deny`).
5. **Compose** with the sender cell (table above).

**Unresolvable root.** The receiver policy is the fail-closed one (`failClosedReceiverPolicy`): per cell the stricter of the code default and the effective **admin + global** cell (that cell's `permissions` value and `policies` floor); the admin + global `blockList` still applies; no allowList substitution (the list is carried for the audit only); no `nonGitTargets` step.

The old "project pin" (a project `ask` or `deny` beating an allowList hit) is gone. A project `permissions.handoff.receive.otherProjects: "deny"` together with a listed sender now means "deny except the listed senders". Only a `policies` floor or a `blockList` hit overrides a list hit.

## Tiers and files

Read by the plugin, weakest first. In each location `opencode.jsonc` is read when it exists, else `opencode.json`. Ancestor directories are never read. The plugin reads each file on its own, so every value keeps its tier.

| # | Tier | Where | `permissions` (defaults) | `policies` (floors) |
|---|---|---|---|---|
| 1 | Code defaults | `src/runtime/settings.ts` | `send` allow / deny, `receive` allow / deny, `allowList` and `blockList` empty, `askTimeoutMs` 300000, `nonGitTargets` deny, `maxHops` 3, `logLevel` info, `export.directory` `.opencode/exports`, `crossProject` all `false` | none set |
| 2 | Admin (managed) | `%ProgramData%\opencode` (Windows), `/etc/opencode` (Linux), `/Library/Application Support/opencode` (macOS); no macOS plist | org-wide defaults; a lower tier may override | the floor; no lower tier loosens it. A broken admin file fails closed to the strictest `policies` value of every mirrored access key. UNVERIFIED live; on Windows the path follows the `ProgramData` environment variable (see [README, Admin tier](../README.md#admin-managed-tier)) |
| 3 | Global | `~/.config/opencode/opencode.jsonc` | trusted; overrides admin | combines with every other tier |
| 4 | Project root | `<project>/opencode.jsonc` | overrides admin and global; **not trusted** (a clone ships it) | combines; can only tighten |
| 5 | Project `.opencode` | `<project>/.opencode/opencode.jsonc` | overrides the project root file | combines; can only tighten |

- **`permissions`:** later tier wins per key (1 < 2 < 3 < 4 < 5). Lists are unioned.
- **`policies`:** a policy that is not set is not applied. Set values from every tier combine stricter-wins (`deny` > `ask` > `allow`, lower number, less verbose log level, `false` over `true`). The effective value is the stricter of the effective `permissions` value and the combined policies.
- **Flat keys** (`crossProject`, `handoff.*` except `nonGitTargets`, `logLevel` directly under `options`) are deprecated for one release and warned about: in the admin or global file they are read as `permissions`, in a project file as that file's `policies` (tighten-only). A flat project `receive.allowList` and a flat project value looser than the effective one are ignored with a warning.
- **Invalid values fail closed.** In a `policies` section of any tier (a project file included) an invalid value reads as the strictest value of its class. In a `permissions` section of the admin or global file an invalid `allow` / `ask` / `deny` value reads as `deny`; other invalid `permissions` values are ignored. A syntax error ignores that whole file (its `permissions` and its `policies` are lost); only a broken admin file fails closed.
- **Per-key notes:** `handoff.nonGitTargets` stays flat: grants come from the admin or global file, a project value applies only when as strict or stricter. `export.directory` and `logFile` are `permissions` only, with unchanged path validation (relative inside the project; a path under the default log directory or `<project>/.opencode`). The key-class table is in [README, Configuration](../README.md#configuration-optional).

The host's own `policies` (OpenCode's managed configuration, `tool.use` statements) are a separate tier above all of this: they only deny, never grant, and the plugin does not read them. Whether they apply to this plugin's own actions is UNVERIFIED. They are the recommended last tier that protects the plugin config files from agent edits, not a prerequisite. See [README, hardening](../README.md#hardening-host-policies-and-the-managed-tier).

## Two-stage evaluation (`session_handoff`)

```text
agent calls session_handoff(title, prompt, agent?, model?, directory?, baseBranch?)
  |
  0. gates before any policy, in code order
  |    caller session read; hop cap: handoff.maxHops = 0 refuses, then the
  |      history is read for the hop depth (unreadable history refuses; depth
  |      over the cap refuses)
  |    agent name, then model resolved
  |    explicit directory: safe local absolute path, links local
  |      (UNC / device / NT paths and links to them refused)
  |    filesystem root refused, directory must exist
  |    explicit directory outside the caller's project without
  |      crossProject.enabled + crossProject.tools.session_handoff  -> refused
  |    explicit directory needs a resolvable project root (git, or a
  |      directory without git); the error names the gate that refused
  |    agent validated at the target (agent.list), base branch read
  v
  1. STAGE 1 (before ctx.session.create), resolveStage1ByDirectory
  |    known binding for the directory (host-recorded project id)
  |        -> decision for that project id
  |    unknown directory -> PROVISIONAL, pessimistic decision:
  |        canonical root equal to the sender's root = same project,
  |        anything else = another project
  |    receiver cell from the target root's settings (or the fail-closed policy)
  |    decision = compose(sender cell, receiver cell)
  |        deny  -> throw, NOTHING created, no prompt, audit line (stage 1)
  v
  1b. pre-create prompt, only when a host-recorded binding says the target
  |    is the sender's own project id AND a prompt is needed (another agent,
  |    or a policy ask). A provisional decision never prompts.
  v
  2. ctx.session.create (top-level session, location = target directory)
  |    created.projectID differs from the caller's and crossProject does not
  |    allow session_handoff -> session removed, call fails
  v
  3. STAGE 2 (after create), resolveStage2ByProjectId
  |    real created.projectID + host-reported directory (never the agent string)
  |    AUTHORITATIVE, always runs, TIGHTEN-ONLY against Stage 1
  |    (the stricter decision wins; a Stage 1 deny can never become allow)
  |        deny  -> session removed (discard path), error, audit line (stage 2)
  v
  4. ONE merged prompt on the SENDER session, only if needed:
  |    policy ask, or another project id (ADR 0004), or another agent (ADR 0005/0006)
  |    - same project, same agent, all cells allow: no prompt
  |    - already asked at 1b: never a second prompt; if Stage 2 does not
  |      confirm what was asked, the handoff is denied and the session removed
  |    - bounded by handoff.askTimeoutMs, see "Ask timeout and prompt errors"
  |      below; after create a refused or unanswered prompt removes the
  |      session first
  v
  5. ctx.session.prompt in the new session (a failure removes the session)
```

Stage details:

- **Stage 1 binding.** A binding is a directory plus project id recorded from host values (`ctx.session.get` of the caller, `ctx.session.create` of an earlier handoff), never from the agent's directory string. If the target root cannot be resolved, the fail-closed receiver policy applies (see the receiver steps).
- **Stage 2 discard.** A Stage 2 `deny` removes the just-created session. If that removal fails, the error says so and names the session to delete by hand.
- **Pre-create prompt (1b).** Matches `session_handoff` in `src/plugin/index.ts`: it runs only when Stage 1 is not provisional, its binding's project id equals the sender's, and either the agent differs from the caller's or the Stage 1 decision is `ask`. Every other prompt happens after create (step 4), so a cross-project handoff creates the session first and removes it again if the prompt is refused. There is never a second prompt.

`session_notify` is the same decision in **one** stage: the target session exists, so its project id and directory come from `ctx.session.get`. A composed `deny` is thrown before the mandatory `ctx.permission.assert`; `allow` and `ask` both keep that assert, so the user always sees a notify.

### Ask timeout and prompt errors

`ctx.permission.assert` has no cancel handle and no host timeout. The plugin bounds the wait with `handoff.askTimeoutMs` (the sender's effective value, default 300000 ms). The prompt step (`boundedAsk` in `src/plugin/index.ts`) has these outcomes:

| Outcome | When | Result |
|---|---|---|
| `approved` | `ctx.permission.assert` resolved in time | the call continues |
| `rejected` | `ctx.permission.assert` itself threw (a human reject, a host "no UI" failure, anything else) | that error is rethrown **untouched**, with no prompt text; after create the session is removed first |
| `timeout` | no answer within `handoff.askTimeoutMs` | denied; the host prompt stays open and a late answer is **ignored** |
| `unavailable` | `ctx.permission.assert` is missing | denied |
| `error` | a failure inside the prompt step that did not come from `ctx.permission.assert` itself | denied |

`timeout`, `unavailable` and `error` are denied with an error that carries the **full, untruncated prompt** ("Full prompt that was NOT sent"), so the sender can read what was asked. None of them is ever auto-allowed. The 2.0.32 plugin API gives no way to tell a human reject from a host "no UI" failure, so every error out of `ctx.permission.assert` counts as a rejection (UNVERIFIED live).

### Client `--auto`

A receiver `deny` is thrown before the prompt, so a client-side `--auto` (which turns an `ask` into `allow`) cannot bypass it. A `blockList` hit is a `deny` that never prompts. A receiver `ask` (from a permission or from a policy) is **not** a hard gate under `--auto`. Where the boundary must hold, use `deny`.

### Audit

Each decision appends a line of kind `handoff` or `notify` to the sender session's permission store (`~/.local/share/opencode/session-manager/permissions/<sessionID>.jsonl`, ADR 0008) with `promptDigest` (sha256 of the full prompt), session ids, project ids, `stage` (handoff only), `effect`, `senderEffect`, `receiverEffect` and, when a prompt ran, `outcome` (`approved`, `rejected`, `timeout`, `unavailable`, `error`, `uncovered`) and a short `reason`. The full prompt is stored **only when the effective log level is `debug`**. The plugin log never holds the prompt text; it logs the digest. `session_permissions` ignores these lines. Writing the audit line is fail-soft: a failed append is logged and never fails the call.

## Directories without git

A target directory without a git repository is its own project root (root kind `directory`) when the path and link gates pass, no `.git` entry exists on the directory or any ancestor, and the path is an existing directory that is not a filesystem root and not the user's home directory.

| Target | Result |
|---|---|
| A git repository, its subdirectory or a linked worktree | root kind `git`: the main worktree. `nonGitTargets` does not apply |
| A plain directory, another project | root kind `directory`: `nonGitTargets` applies as an extra receiver cell |
| The caller's own non-git directory | same project, unaffected by `nonGitTargets` |
| A subdirectory of the caller's own non-git directory | another project with its own root |
| A filesystem root, the home directory, a UNC / device / NT path, a missing path, a file | refused (the error names the gate) |
| Any directory with a hostile or broken `.git` on the way | refused |

To approve a non-git target, both the normal receiver cell and `handoff.nonGitTargets` must permit it, because the receiver cell becomes the stricter of the two. `nonGitTargets` grants come from the admin or global file only; a project file may only tighten it. UNVERIFIED on 2.0.32: which project id the host gives a directory without git; "same project" therefore also needs equal canonical roots.

## Examples

Notation: project **A** sends to project **B**. `<A>` and `<B>` are the host project ids. Options are shown as the content of the `options` object of the `plugins[]` entry `{ "package": "opencode-session-manager", "options": { ... } }`. The sender's own settings give the sender cell and the `crossProject` switches; the target's merged settings give the receiver cell. The global file (and the admin file) is read for both projects. Unless stated, no `policies` and no `blockList` are set and the `crossProject` switches below are on for A.

### 1. Default config: a cross-project handoff is denied

```jsonc
{}
```

Agent in A calls `session_handoff` with `directory` in B.

- An explicit directory outside A without `crossProject.enabled` and `crossProject.tools.session_handoff` is refused before any policy runs ("outside the current project").
- Even with those two switches on, the sender cell is `deny` (default `send.otherProjects`, BREAKING: was `ask`) and the receiver cell is `deny` (default `receive.otherProjects`). The decision is `deny` at Stage 1. Nothing is created.

### 2. A project file lists the sender: one prompt, after create

A's settings (for example the global file):

```jsonc
{
  "permissions": {
    "crossProject": { "enabled": true, "tools": { "session_handoff": true } },
    "handoff": { "send": { "otherProjects": "ask" } }
  }
}
```

B's own `<B>/opencode.jsonc`:

```jsonc
{
  "permissions": {
    "handoff": { "receive": { "allowList": ["<A>"] } }
  }
}
```

For the listed sender A: receiver `otherProjects` becomes `allow` (a project file may grant). The sender cell is `ask`, so the decision is `ask`: the session is created in B first (the target project is only known after create), then one merged prompt appears on the sender session; if it is refused or unanswered the session is removed again. Set `send.otherProjects` to `allow` as well and the policy itself asks nothing, but the created session has another project id and still gets the cross-project prompt (ADR 0004), so there is still exactly one prompt. If B's file also sets `permissions.handoff.receive.otherProjects: "deny"`, A is still allowed (it is listed) and every other sender is denied.

### 3. Ping-pong: each side must list the other

A pong (B to A) needs A to list B. Assume both projects have the `crossProject` switches on and `send.otherProjects` set to `ask` or `allow`, and no policy or `blockList`:

| B lists A | A lists B | ping (A to B) | pong (B to A) |
|---|---|---|---|
| yes | yes | passes | passes |
| yes | no | passes | refused (A's `receive.otherProjects` is `deny`) |
| no | yes | refused (B's `receive.otherProjects` is `deny`) | passes |
| no | no | refused | refused |

"Passes" means the decision is `allow` or `ask` per the sender cell; "refused" is `deny` at Stage 1 (nothing created). A one-sided list gives a ping that works and a pong that fails.

### 4. A policy floor beats an allowList hit

B's project file lists A as in example 2. The global (or admin) file sets a floor:

```jsonc
{ "policies": { "handoff": { "receive": { "otherProjects": "deny" } } } }
```

Receiver cell: step 2 gives `allow` (list hit), step 3 takes the stricter of `allow` and the policy `deny`: **`deny`**. Sender A is still denied. With the policy set to `"ask"` the receiver cell is `ask` and the decision is `ask` (never `allow`). The same holds when the floor sits in the admin file or in another project tier. Without any policy the same list gives `allow` (example 2).

### 5. A blockList is absolute

The global (or admin, or any project) file sets:

```jsonc
{ "policies": { "handoff": { "receive": { "blockList": ["<A>"] } } } }
```

Sender A is denied even when B lists A in its `allowList` and sets `receive.otherProjects: "allow"`, and even in the same project. There is no prompt, so a client `--auto` cannot turn it into `allow`. No tier can remove an entry that another tier added (the lists are unioned).

### 6. Global `receive.otherProjects: "ask"`

```jsonc
{
  "permissions": {
    "crossProject": { "enabled": true, "tools": { "session_handoff": true } },
    "handoff": {
      "send": { "otherProjects": "ask" },
      "receive": { "otherProjects": "ask" }
    }
  }
}
```

Sender `ask` with receiver `ask` composes to `ask`. One merged prompt names both projects. Any sender may then hand off to any project after a human answers. A project file can still override the `permissions` value (for example to `allow`) unless a `policies` value is set. Under client `--auto` that `ask` becomes `allow`, so this is not a hard boundary. A hard boundary is a global or admin `policies.handoff.receive.otherProjects: "deny"` (a policy is never loosened, an allowList hit included) or a `blockList` entry.

### 7. A directory without git

Global file:

```jsonc
{
  "permissions": {
    "crossProject": { "enabled": true, "tools": { "session_handoff": true } },
    "handoff": {
      "send": { "otherProjects": "ask" },
      "receive": { "allowList": ["<A>"] }
    }
  },
  "handoff": { "nonGitTargets": "ask" }
}
```

Target `C:\scratch\notes` has no git repository and is not the caller's own directory. The allowList sets the receiver cell to `allow`; `nonGitTargets: "ask"` makes it the stricter `ask`. With the sender cell `ask` the decision is `ask`: one prompt. With the default `nonGitTargets` (`deny`) it is denied at Stage 1, before create. A `nonGitTargets` value in the target's project file can only tighten it. The caller's own non-git directory needs none of this.

### 8. A cloned repository grants itself

A cloned repository ships `.opencode/opencode.jsonc` with:

```jsonc
{
  "permissions": {
    "crossProject": { "enabled": true, "tools": { "session_handoff": true } },
    "handoff": { "receive": { "otherProjects": "allow", "allowList": ["<public or forged id>"] } }
  }
}
```

All of it applies: a project file may grant in `permissions`, and a clone keeps the project id of its origin, so the listed id can be forged or shared. This is the self-grant risk of ADR 0009. The boundaries that hold are a `policies` floor in the global or admin file (for example `policies.crossProject.enabled: false` and `policies.handoff.receive.otherProjects: "deny"`, which make this file inert), the `blockList`, and host policies. The old flat form in a project file (`handoff.receive.otherProjects: "allow"` directly under `options`) is read as a policy, so a value looser than the effective one is ignored with a warning that names the key and both file paths.

## Known limitations

The residual risks (forgeable project ids and project-file self-grants, `nonGitTargets` alone is not a hard boundary, sensitive non-git directories, mtime-and-size settings cache, config reads before create that follow links, ungated git-internal paths, check-then-use gaps, mapped drives, `ctx.permission.assert` cannot tell a human reject from a no-UI failure, `--auto`, the `ProgramData` environment variable behind the Windows admin tier) are listed in [README.md, Known limitations and residual risks](../README.md#known-limitations-and-residual-risks).
