# Handoff and notify permission matrix

How `session_handoff` and `session_notify` decide whether a session may be created in, or a prompt sent to, another project. This is the reference for the receiver-side policy. The overview, the tighten-only rule and the known limitations are in [README.md, Security](../README.md#security).

Sources (re-read for this document): `src/runtime/settings.ts` (header comments, schema, merge functions), `src/runtime/handoff-policy.ts` (`compose`, `decide`, `explainProjectRoot`, `resolveStage1ByDirectory`, `resolveStage2ByProjectId`), `src/plugin/index.ts` (`session_handoff`, `session_notify`, `boundedAsk`, `auditPolicy`).

Everything that needs a live OpenCode V2 host is **UNVERIFIED**: this was written and tested offline against a fake plugin context only.

## The 3x3 matrix

The decision is the sender cell composed with the receiver cell. Rule: **`deny` wins; else `ask` if either side asks; else `allow`.**

| Sender cell \ Receiver cell | `allow` | `ask` | `deny` |
|---|---|---|---|
| `allow` | allow | ask | deny |
| `ask` | ask | ask | deny |
| `deny` | deny | deny | deny |

- **Sender cell:** the sender's `handoff.send.sameProject` when the target is the caller's own project, else `handoff.send.otherProjects`. Defaults: `allow` and `ask`.
- **Receiver cell:** the target project's `handoff.receive.sameProject` or `handoff.receive.otherProjects`. Defaults: `allow` and `deny`. It is read from the target's settings at the **host-resolved project root** of the target, never from the directory string the agent passed.
- **Result `ask`:** one permission prompt on the **sender** session. There is no prompt on the receiver and no client attached to the target.
- **Result `deny`:** an error. For `session_handoff` at Stage 1 nothing is created; at Stage 2 the created session is removed again. For `session_notify` the error is thrown before the mandatory `ctx.permission.assert`.

With the defaults:

| Case | Sender cell | Receiver cell | Decision |
|---|---|---|---|
| Same project | `allow` | `allow` | allow (no policy prompt) |
| Another project | `ask` | `deny` | deny |

### Same project

"Same project" is true only when **all three** hold: the project ids are equal, the target root resolves, and the sender's own host-resolved root is canonically equal to the target root. An unknown sender root, an unresolvable target root or different roots mean another project.

### Overlays on the receiver cell

Applied in this order, only when the target is **another project**:

1. **allowList.** The sender's project id is in the target's **global** `handoff.receive.allowList` and no project tier pinned `receive.otherProjects` to `ask` or `deny`: the receiver cell becomes `allow`. A project pin (even one looser than the effective `deny`, so not applied itself) beats the list: the cell stays the stricter of the merged cell and the pin.
2. **nonGitTargets.** The target's root is a [directory without git](#directories-without-git): the receiver cell becomes the stricter of the cell above and `handoff.nonGitTargets` (default `deny`).
3. **Unresolvable root.** The receiver policy is the fail-closed one: per cell the stricter of the code default and the **global** receive cell, no allowList substitution.

## Tiers, strongest authority first

| # | Tier | Where | May grant? | May tighten? | Notes |
|---|---|---|---|---|---|
| 1 | Managed / host policy | `policies` in OpenCode's managed (system) configuration, `%ProgramData%\opencode` on Windows | No. Policies only deny, they never grant | Yes: hard-deny OpenCode permission checks (`tool.use`) | Per the OpenCode V2 docs only the managed / system configuration outranks user and project files (precedence sourced from https://opencode.ai/v2/docs/policies/ and https://opencode.ai/v2/docs/config/; UNVERIFIED offline). Whether it applies to this plugin's own actions is UNVERIFIED. The plugin code never reads it. Recommended as the last, strictest tier, not a prerequisite. See [README, hardening](../README.md#hardening-host-policies-and-the-managed-tier) |
| 2 | Global plugin options (its own tier, separate from host policy) | `~/.config/opencode/opencode.jsonc` (else `.json`), `plugins[]` entry for `opencode-session-manager`, `options` | **Yes**: the only tier that can grant (`crossProject.*`, `send.*`, `receive.*`, `receive.allowList`, `nonGitTargets`, `maxHops`, `askTimeoutMs`, `logLevel`) | Yes | Trusted. Granting here is supported but NOT recommended: a grant applies to every project on the machine. Host policies cannot grant, so they do not replace a grant; they protect this file and the project files from agent edits (tier 1). An invalid cell here fails closed to `deny` |
| 3 | Project `.opencode` | `<project>/.opencode/opencode.jsonc` | No: a looser value is ignored with a warning naming key and both paths | Yes, per key (see below) | Overrides the project's direct file for `export.directory` and `logFile` |
| 4 | Project direct | `<project>/opencode.jsonc` | No | Yes, per key | Often committed to a cloned repository, which is why it cannot grant |
| 5 | Code defaults | `src/runtime/settings.ts` | n/a | n/a | `send` allow / ask, `receive` allow / deny, `allowList` empty, `askTimeoutMs` 300000, `nonGitTargets` deny, `maxHops` 3, `logLevel` info, `export.directory` `.opencode/exports`, `crossProject` all `false` |

Only the three plugin files (tiers 2 to 4) are read by the plugin. In each location `opencode.jsonc` is read when it exists, else `opencode.json`. Ancestor directories are never read. A syntax error ignores that whole file for this plugin's options (for grants this fails closed; a broken **global** file also loses its explicit restrictions, which fall back to the looser defaults).

What a project tier (3 and 4) may do per key:

| Key | Project file may |
|---|---|
| `crossProject.enabled`, `crossProject.tools.<tool>` | set `false` only |
| `handoff.send.*`, `handoff.receive.*`, `handoff.nonGitTargets` | set a value as strict or stricter than the effective one (`allow` < `ask` < `deny`) |
| `handoff.receive.allowList` | nothing (ignored with a warning) |
| `handoff.maxHops`, `handoff.askTimeoutMs` | lower only |
| `logLevel` | choose a level less verbose than the effective one only |
| `export.directory` | a relative path inside the project (also required of the global file) |
| `logFile` | a path under the default log directory or `<project>/.opencode` (also required of the global file) |

A project `ask` or `deny` on a `receive` cell is also a **project pin**: it blocks the allowList substitution (see overlay 1).

## Two-stage evaluation (`session_handoff`)

```text
agent calls session_handoff(title, prompt, agent?, model?, directory?, baseBranch?)
  |
  0. gates before any policy
  |    hop cap (handoff.maxHops), model, safe local absolute directory
  |    (UNC / device / NT paths and links to them refused), filesystem root,
  |    directory exists, agent validated at the target, base branch read
  |    explicit directory outside the caller's project without
  |      crossProject.enabled + crossProject.tools.session_handoff  -> refused
  |    explicit directory needs a resolvable project root (git, or a
  |      directory without git); the error names the gate that refused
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

- **Stage 1 binding.** A binding is a directory plus project id recorded from host values (`ctx.session.get` of the caller, `ctx.session.create` of an earlier handoff), never from the agent's directory string. If the target root cannot be resolved, the fail-closed receiver policy applies (overlay 3).
- **Stage 2 discard.** A Stage 2 `deny` removes the just-created session. If that removal fails, the error says so and names the session to delete by hand.
- **Pre-create prompt (1b).** Matches `session_handoff` in `src/plugin/index.ts`: it runs only when Stage 1 is not provisional, its binding's project id equals the sender's, and either the agent differs from the caller's or the Stage 1 decision is `ask`. Every other prompt happens after create (step 4). There is never a second prompt.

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

A receiver `deny` is thrown before the prompt, so a client-side `--auto` (which turns an `ask` into `allow`) cannot bypass it. A receiver `ask` is **not** a hard gate under `--auto`. Where the boundary must hold, use `deny`.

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

To approve a non-git target, both the normal receiver cell and `handoff.nonGitTargets` must permit it, because the receiver cell becomes the stricter of the two. Grants come from the **global** file only. UNVERIFIED on 2.0.32: which project id the host gives a directory without git; "same project" therefore also needs equal canonical roots.

## Examples

All examples put the options in the **global** `~/.config/opencode/opencode.jsonc`, in the `plugins[]` entry `{ "package": "opencode-session-manager", "options": { ... } }`; only the `options` content is shown.

### 1. Default config: a cross-project handoff is denied

```jsonc
{}
```

Agent in project A calls `session_handoff` with `directory` in project B.

- An explicit directory outside A without `crossProject.enabled` and `crossProject.tools.session_handoff` is refused before any policy runs ("outside the current project").
- Even with those two switches on, the cells are sender `ask` (default `send.otherProjects`) and receiver `deny` (default `receive.otherProjects`). The decision is `deny` at Stage 1. Nothing is created.

### 2. allowList: a trusted sender may hand off, with one prompt

```jsonc
{
  "crossProject": { "enabled": true, "tools": { "session_handoff": true } },
  "handoff": { "receive": { "allowList": ["<project id of A>"] } }
}
```

For a sender whose project id is listed: receiver `otherProjects` becomes `allow`. The sender cell stays `ask`, so the decision is `ask`: one prompt on the sender session, then the session is created. Set `send.otherProjects` to `allow` as well and the policy itself asks nothing, but a created session with another project id still gets the cross-project prompt (ADR 0004), so there is still exactly one prompt. If project B's own `opencode.jsonc` pins `handoff.receive.otherProjects` to `deny` (or `ask`), the pin beats the list: the handoff is denied (or asks).

### 3. Global `receive.otherProjects: "ask"`

```jsonc
{
  "crossProject": { "enabled": true, "tools": { "session_handoff": true } },
  "handoff": { "receive": { "otherProjects": "ask" } }
}
```

Sender `ask` (default) with receiver `ask` composes to `ask`. One merged prompt names both projects. Any sender may then hand off to any project after a human answers. Under client `--auto` that `ask` becomes `allow`, so this is not a hard boundary. A hard boundary is global `receive.otherProjects: "deny"` with the sender absent from the global `allowList`.

### 4. A directory without git

```jsonc
{
  "crossProject": { "enabled": true, "tools": { "session_handoff": true } },
  "handoff": {
    "receive": { "allowList": ["<project id of A>"] },
    "nonGitTargets": "ask"
  }
}
```

Target `C:\scratch\notes` has no git repository and is not the caller's own directory. The allowList sets the receiver cell to `allow`; `nonGitTargets: "ask"` makes it the stricter `ask`. With the sender cell `ask` the decision is `ask`: one prompt. With the default `nonGitTargets` (`deny`) it is denied at Stage 1, before create. The caller's own non-git directory needs none of this.

### 5. A project file tries to grant

A cloned repository ships `.opencode/opencode.jsonc` with `crossProject.enabled: true` and `handoff.receive.otherProjects: "allow"`. Both are ignored. Each ignored value is logged as a warning that names the key and both file paths. Only the same keys set to a stricter value would apply.

## Known limitations

The residual risks (forgeable project ids, `nonGitTargets` alone is not a hard boundary, sensitive non-git directories, mtime-and-size settings cache, config reads before create that follow links, ungated git-internal paths, check-then-use gaps, mapped drives, `ctx.permission.assert` cannot tell a human reject from a no-UI failure, `--auto`) are listed in [README.md, Known limitations and residual risks](../README.md#known-limitations-and-residual-risks).
