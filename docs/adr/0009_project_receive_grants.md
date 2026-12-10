---
id: 0009_project_receive_grants
title: Let the receiving project grant handoffs through permissions and policies sections
status: Proposed
date: 2026-11-04
tags: [security, permissions, settings, handoff, admin-tier]
---

# ADR - Project receive grants

The plugin options split into `permissions` (defaults that any tier, a project file included, may override) and `policies` (floors that no tier loosens), plus an absolute `receive.blockList` and an admin (managed) tier, so the receiving project decides who may hand off to it.

## Context

- **Grants came from the global file only.** ADR 0004 (amendment 2026-10-20) let only the global file set `crossProject` grants, and the receiver-side handoff policy (`src/runtime/handoff-policy.ts`) honoured `receive.allowList` from the global file only. A project file was tighten-only. A project `ask` or `deny` on a receive cell was a "pin" that beat an allowList hit.
- **The receiving project is the one with the knowledge.** It knows which other projects may start sessions in it. With a global-only list the user has to edit a machine-wide file for every project pair, and the list applies to every project on the machine.
- **Two properties of a project file cannot be fixed.** A committed project file arrives with a clone. Project ids are not secret and a clone keeps the id of its origin. The old pin rule did not stop a hostile clone either (the review of the first draft of this design found it); it only made the file look safer than it was.
- **The 2.0.32 plugin context exposes no config or tier information.** The plugin reads every tier file itself (settings.ts), each one on its own, so every value keeps its provenance. That is why a tier-aware merge is possible at all.
- **A managed tier for organisations is wanted.** OpenCode has a managed (system) config directory. Whether the host lets that file carry plugin `options` is UNVERIFIED.
- Prior records: ADR 0004 (cross-project model, default deny), ADR 0007 (V2 port, flat `session-manager.jsonc` style options), ADR 0008 (permission store, audit lines). The design plan is `PLAN_project_receive_grants.md` (approved 2026-11-04).

## Decision

### Two sections inside `plugins[].options`

Both sections live inside the `options` object of this package's `plugins[]` entry in `opencode.jsonc` (no clash with the host's own array-valued `permissions` key).

- **`permissions`:** defaults. Later tier wins per key. A project file may loosen a value, grants included (receive cells, `receive.allowList`, `crossProject`).
- **`policies`:** floors. A policy that is not set is not applied. Set values from every tier combine by "stricter wins": `deny` over `ask` over `allow`; the lower number; the less verbose log level; `false` over `true`. A project policy can therefore only tighten.
- **Effective value** = stricter of the effective `permissions` value and the combined `policies` value. Nothing loosens a set policy: no tier, no `permissions` value, no allowList hit.

Config shape (every mirrored key may appear in both sections):

```jsonc
{
  "plugins": [{
    "package": "opencode-session-manager",
    "options": {
      "permissions": {
        "crossProject": { "enabled": false, "tools": { "session_list": false } },
        "handoff": {
          "send": { "sameProject": "allow", "otherProjects": "deny" },
          "receive": { "sameProject": "allow", "otherProjects": "deny", "allowList": [] },
          "maxHops": 3,
          "askTimeoutMs": 300000
        },
        "export": { "directory": ".opencode/exports" },
        "logLevel": "info"
      },
      "policies": {
        "crossProject": { "enabled": false },
        "handoff": {
          "send": { "otherProjects": "deny" },
          "receive": { "otherProjects": "deny", "blockList": ["<project id>"] },
          "maxHops": 1
        },
        "logLevel": "warn"
      }
    }
  }]
}
```

### Key classes

`MIRRORED_KEYS` in `src/runtime/settings.ts` is the table. A key either appears in both sections with a strictness order, or it is outside the mirror for a stated reason.

| Key | `permissions` | `policies` | Kind and strictness | Merge across tiers |
| --- | --- | --- | --- | --- |
| `crossProject.enabled`, `crossProject.tools.<tool>` | yes | yes | flag, `false` is stricter | later wins / stricter wins |
| `handoff.maxHops` | yes | yes | count (integer, 0 or more), lower is stricter | later wins / stricter wins |
| `handoff.askTimeoutMs` | yes | yes | positive integer, lower is stricter | later wins / stricter wins |
| `handoff.send.{sameProject,otherProjects}` | yes | yes | effect, `deny` > `ask` > `allow` | later wins / stricter wins |
| `handoff.receive.{sameProject,otherProjects}` | yes | yes | effect, `deny` > `ask` > `allow` | later wins / stricter wins |
| `logLevel` | yes | yes | level, less verbose is stricter | later wins / stricter wins |
| `handoff.receive.allowList` | yes | no | list of sender project ids | union over all `permissions` layers |
| `handoff.receive.blockList` | no | yes | list of sender project ids | union over all `policies` layers, absolute |
| `handoff.nonGitTargets` | flat only | flat only | effect | unchanged ladder: grants from a non-project file only, a project value must be as strict or stricter |
| `export.directory` | yes | no | relative path inside the project | unchanged: the strongest tier with a valid value wins; path validation unchanged |
| `logFile` | yes | no | path | unchanged: bounded by plugin setup regardless of tier |

Why the three exceptions: `nonGitTargets` is out of scope for this change (TODO row added); `export.directory` and `logFile` are path values with no "stricter" order, so only `permissions` carries them and their existing validation stays.

### Tiers and precedence

Tiers, weakest first. In each location `opencode.jsonc` is read when it exists, else `opencode.json`. Ancestor directories are never read.

| # | Tier | File |
| --- | --- | --- |
| 1 | Code default | `src/runtime/settings.ts` |
| 2 | Admin (managed) | `%ProgramData%\opencode` (Windows), `/etc/opencode` (Linux), `/Library/Application Support/opencode` (macOS) |
| 3 | Global | `~/.config/opencode/opencode.jsonc` |
| 4 | Project root | `<project>/opencode.jsonc` |
| 5 | Project `.opencode` | `<project>/.opencode/opencode.jsonc` |

- **`permissions`:** code default < admin < global < project root < project `.opencode`. The later tier wins per key. Admin `permissions` are org-wide defaults a project may override. Within one file a `permissions` section value overrides that file's flat key.
- **`policies`:** every tier contributes, the strictest value wins.
- **Lists:** `receive.allowList` and `receive.blockList` are unioned over all tiers; a lower tier cannot remove an entry.
- **`blockList` is absolute.** A hit is `deny` before any other rule.

### Decision order in `decide()`

The receiver side is read from the target project's merged settings at the host-resolved project root, never from the directory string the agent passed. Order (handoff-policy.ts `decide`):

1. **blockList hit** (sender project id in the merged `receive.blockList`): receiver cell `deny`. Applies to the same project and to the fail-closed policy too.
2. **Same project:** the `permissions` value of `receive.sameProject`. **Another project:** `allow` on a hit in the merged `receive.allowList` (only with a resolved root), else the `permissions` value of `receive.otherProjects`.
3. **Policies floor:** the stricter of step 2 and the combined `policies` value of the same cell, when one is set. An allowList hit never loosens it. `allowListBlockedByPin` (name kept) records that a floor overrode a hit.
4. **`nonGitTargets`:** for another project whose root is a non-git directory fallback root, the stricter of the cell above and `nonGitTargets` (default `deny`).
5. **Compose** with the sender cell: `deny` wins, else `ask`, else `allow`. Stage 2 (after `session.create`) is authoritative and tighten-only against Stage 1.

Ping-pong needs each side to list the other. With one side listing only, the ping passes and the pong is refused.

### Fail-closed paths

- **Invalid `policies` value** (wrong type, unknown enum, or a non-object on its path), in every tier including a project file: it reads as the strictest value of its class (`deny`; `maxHops` 0; `askTimeoutMs` 1; `false`; `error`). A broken floor never vanishes. In a project tier this can only tighten.
- **Invalid `permissions` value** in a non-project tier: an `allow|ask|deny` value (or a non-object `handoff`, `send`, `receive`) becomes `deny`; other invalid values are ignored (a policy still bounds them). In a project `permissions` layer an invalid value is ignored.
- **Invalid project `logLevel`** fails closed to `error`. This silences deny audit lines like an explicit project `error`; accepted.
- **Broken admin file** (present, unreadable, unparsable, not an object, or non-object plugin options): the admin tier reads as a `policies` floor with the strictest value of every mirrored access key. `logLevel` is not fail-closed: an `error` floor would drop the broken-file warning and every deny audit line. A missing admin file changes nothing (debug line only).
- **Broken global or project file:** the whole file reads as `{}`; its permissions and its policies are lost. For a broken global file this removes its floors (residual risk below).
- **Unresolvable receiver root:** per cell the stricter of the code default and the effective admin + global cell (its `permissions` value and `policies` floor); the admin + global blockList still applies; no allowList substitution.
- **Invalid sender lists** never invent or remove an entry. An invalid `allowList` is ignored whole with a warning (fewer grants). A `blockList` is read per element: an invalid element is dropped with a warning and the valid entries are kept; a non-array value contributes nothing (warned). Nothing already added by another tier is ever removed, so an invalid element can never un-block a sender.

### Cloned repository and forged id: a project file can self-grant

A committed `opencode.jsonc` or `.opencode/opencode.jsonc` can contain `permissions.handoff.receive.otherProjects: "allow"`, a `receive.allowList` with public or forged project ids, or `permissions.crossProject.enabled: true`. Opening a cloned repository therefore can grant itself:

- inbound handoff and notify from the listed senders (the sender id is the host-recorded project id; a clone keeps the id of its origin, ids are not secret);
- cross-project reach for the tools it enables, and a sender-side `send.otherProjects` of its own.

The old tighten-only rule and the project pin did not prevent this for a hostile repository; they only prevented a loosening of a value the global file had already set. This ADR states the risk instead of hiding it.

A committed project file can also set `permissions.logLevel: "debug"`. Before this change a project `logLevel` could only lower verbosity. Now the effective level is the less verbose of the `permissions` value and any `policies.logLevel` floor, and with no floor the project value wins. At `debug`, `auditPolicy` keeps the **full handoff and notify prompt text** in the JSONL audit store (otherwise only its sha256 digest). Mitigation: a `policies.logLevel` floor (for example `warn`) in the global or admin file.

The real boundaries:

1. **A `policies` floor in the global or admin file.** Example: `policies.handoff.receive.otherProjects: "deny"` keeps every project from receiving from another project, an allowList hit included. `policies.crossProject.enabled: false` (or one tool flag) keeps a project from granting reach. A floor is a machine-wide decision: it also blocks a legitimate `permissions` grant in the global file, so use it for what must never be allowed on this machine.
2. **The `blockList`.** Absolute, unioned over all tiers, no prompt. A blocked sender id stays blocked whatever any project file says.
3. **Host policies** (OpenCode's managed configuration) that protect the plugin's own files from agent edits and deny `tool.use`; see `docs/handoff_permission_matrix.md`. Whether they apply to this plugin's actions is UNVERIFIED.

### `--auto`

A client-side `--auto` turns an `ask` into `allow`. A `deny` is thrown before the prompt, so it cannot be bypassed. A `blockList` hit is a `deny` before any other rule and never prompts. A `policies` value of `ask` is therefore not a hard boundary under `--auto`; where the boundary must hold, use `deny`.

### The git "untracked and ignored" check is dropped

The first design required a project file that grants to be untracked and git-ignored. This ADR drops it:

- It proves nothing about who wrote the file. An agent or a script can write an ignored file just as well as a tracked one.
- It needs a git call against a repository whose config the repository controls. The plugin already hardens its git calls and lists the residuals (handoff-policy.ts, Known limitations); a new call widens that surface for no boundary.
- It does not work for a non-git target, and it blocks the legitimate case of a team that commits a shared, reviewed grant.

The risk is documented in the README and here, and the boundaries above are the ones that hold.

### Admin (managed) tier

- **Directories:** `%ProgramData%\opencode` on Windows, `/etc/opencode` on Linux, `/Library/Application Support/opencode` on macOS. The macOS MDM plist is NOT read. The directory is read-only in the plugin; tests inject a directory through a module seam (`setAdminConfigDirForTests`), not a config key or an environment variable.
- **Treated like the global file:** trusted, flat keys read as `permissions`, same per-key validation. Its `permissions` are the lowest-precedence defaults, its `policies` are the floor. It is the only tier that can set a floor no user file can remove.
- **Residual risk (environment):** on Windows the directory comes from the process environment variable `ProgramData` (used only when it is a local absolute path, else `C:\ProgramData`). A user who can change the environment of the host or service process can redirect the plugin to another directory or drop the admin tier. The admin tier is a boundary only against users who cannot change that environment. Linux and macOS use fixed paths.
- **UNVERIFIED live:** that the host exposes this path to plugins, that managed config may carry plugin `options` at all, and how the host itself merges options across tiers. The plugin reads the file on its own and does not depend on the host's merge.

### BREAKING: send default

The default `permissions.handoff.send` is `{ sameProject: allow, otherProjects: deny }`. Before, `otherProjects` was `ask`. A cross-project handoff now needs a grant (a `permissions.handoff.send.otherProjects` of `ask` or `allow` in the sender's tiers) in addition to the receiver's grant and the `crossProject` switches.

### Migration of flat keys

The old flat keys (`crossProject`, `handoff.*` except `nonGitTargets`, `logLevel` directly in the options) are accepted for one release with a deprecation warning: in the admin or global file they map to `permissions`; in a project file they map to that file's `policies` (tighten-only, as before). A flat project `receive.allowList` is ignored with a warning (a flat project key can never grant); a flat project value looser than the effective value is ignored and recorded in `ignoredGrants`. After one release the flat keys are removed (TODO row).

### Supersedes

- **ADR 0004, amendment 2026-10-20, "Global-only grants":** a project file may now grant `crossProject` through `permissions`. The default stays deny; the floor is `policies`. The rest of ADR 0004 (default deny, two switches, fail-closed parsing, scope fallback, post-filter) stands.
- **ADR 0007, option shape:** the flat settings (`session-manager.jsonc` style, OQ-M) are replaced by the two sections above. The tool list and routes of ADR 0007 are unchanged.
- The "project pin beats an allowList hit" rule of the receiver policy is replaced: a project `permissions.handoff.receive.otherProjects: "deny"` with a listed sender means "deny except the listed senders"; only a `policies` floor or the blockList overrides a list hit.

## Options Considered

| Option | Pros | Cons | Verdict |
| --- | --- | --- | --- |
| `permissions` and `policies` sections in the one options object, key-class table, admin tier | One file format, one reader, one merge routine; the receiving project can grant; floors and a blockList stay out of reach of a project; tiers keep provenance | Two sections to document and keep in sync; a project file can self-grant; flat keys need a migration release | Chosen |
| Separate manager and policy files | Hard split of who may write what | Two readers and two merge routines; a second config surface to find and secure; the stop rule of the plan: switch only if the key-class table needs more than merge routing (it did not) | Rejected |
| Keep grants global-only, project tighten-only (status quo) | No self-grant from a clone | The receiving project cannot decide; every pair is edited in a machine-wide file; the old pin still did not stop a forged id | Rejected |
| Require a project grant file to be untracked and git-ignored | Looks like a guard against a cloned repository | Proves nothing about the writer; adds a git call against repository-controlled config; fails for non-git targets; blocks shared reviewed grants | Rejected |
| Pin sender project ids (match id plus root path or key) | Would narrow a forged id | A clone keeps the id and can fake the pinned fields; adds a secret-management problem; no host support to verify a sender | Rejected |
| Read only the host's merged `ctx.options` | No file reads in the plugin | The 2.0.32 context exposes no tier information, so provenance is lost and a project file cannot be told from a global one | Rejected |

## Research

- The plugin context of `@opencode/plugin` 2.0.32 exposes no config or tier information (ADR 0007 Research). Every tier file is therefore read directly by `src/runtime/settings.ts`.
- Code: `src/runtime/settings.ts` (`MIRRORED_KEYS`, `readTiers`, `mergeMirroredKey`, `mergeSenderList`, `brokenAdminOptions`, `platformAdminConfigDir`) and `src/runtime/handoff-policy.ts` (`decide`, `failClosedReceiverPolicy`).
- Commits: b541d53 settings, e8641a8 `decide()`, ddfb354 admin tier, 58f3a63 tests (1225 passed, 2 skipped offline).
- Review findings that shaped the final fail-closed rules: an invalid policy value must not vanish (fail closed to the strictest value of its class); a broken admin file hid its own warning through a `logLevel` floor of `error` (hence `logLevel` is excluded from the broken-admin fail-closed).

## Consequences

- Positive: the receiving project can say who may hand off to it, in its own file, without editing a machine-wide one.
- Positive: floors and the blockList give a global or admin owner a boundary no project file can loosen; an invalid floor fails closed.
- Negative, accepted: a cloned repository can self-grant inbound handoff and `crossProject` unless the user sets a global or admin `policies` floor. Setting one is a machine-wide decision.
- Negative, accepted: a committed project `permissions.logLevel: "debug"` makes the audit store keep full handoff and notify prompt text unless a `policies.logLevel` floor sits in the global or admin file.
- Negative, accepted: a broken global or project file loses its own floors (only a broken admin file fails closed).
- Negative, accepted: on Windows the admin directory depends on the `ProgramData` environment variable.
- Negative, accepted: an invalid project `logLevel` fails closed to `error`, which also silences deny audit lines.
- Breaking: the default `permissions.handoff.send.otherProjects` changes from `ask` to `deny` (CHANGELOG).
- Follow-up: the README, `docs/TOOL_SPEC.md` and `docs/handoff_permission_matrix.md` are updated for this model; the remaining follow-ups are the TODO.md Epic M rows M6 to M9 (listed below and collected Minors).
- Follow-up: move `handoff.nonGitTargets` into the sections; remove the flat keys after one release; live-verify the admin tier (TODO.md Epic M).
- Follow-up: ADR 0004 and ADR 0007 get a pointer to this record.

## Notes

UNVERIFIED (needs a live V2 host; this work was written and tested offline against a fake plugin context):

1. The admin path is read as expected on a real host, and the host lets managed config carry plugin `options`.
2. The host's own option merge across tiers does not conflict with the plugin's direct reads.
3. The `plugins[]` entry is matched by `package` equal to `opencode-session-manager` or `opencode-session-manager@<version>`; how the host treats `{env:}` substitution and a dev-shim entry is open (TODO.md J1).
4. On Windows, the service process sees the same `ProgramData` as an interactive shell.
5. Which project id the host gives a clone, a linked worktree and a non-git directory (a clone keeps the id of its origin: the self-grant risk relies on it).
6. `ctx.permission.assert` prompts and client `--auto` behaviour for a policy `ask` (ADR 0007 Notes 3 and 14, handoff matrix).
7. Whether host policies cover this plugin's own actions and protect its config files from agent edits.

Revisit triggers: a host API that exposes the config tier of a value; a way to verify a sender project id; the host's managed config accepting plugin options (then check Note 1 and 2 and update the admin section).
