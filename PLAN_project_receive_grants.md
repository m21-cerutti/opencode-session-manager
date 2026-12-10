# PLAN: project receive grants, `permissions` / `policies` sections, admin tier

Status: APPROVED by the user (2026-11-04). Hand-off immediately, no wait for the other session.

## Goal

Let the receiving project decide who may hand off to it: split the plugin options into `permissions` (defaults, project-overridable) and `policies` (floors, never loosened by a project), add a project-capable `receive.allowList`, an absolute `receive.blockList`, and an admin (managed) tier.

## Assumptions

| # | Assumption | Source |
|---|---|---|
| 1 | Today grants come from the global file only; project files are tighten-only; `receive.allowList` is global-only; a project `ask`/`deny` on a receive cell is a "pin" that beats an allowList hit (`settings.ts` mergeEffectCell/mergeAllowList, `handoff-policy.ts` `decide()`). | research |
| 2 | Both sections live inside `plugins[].options` (no clash with the host's array-valued `permissions` key). The 2.0.32 plugin context exposes no config or tier information, so the plugin reads every tier file itself. | research (`tmp/research_managed_config.md`) |
| 3 | Admin (managed) config: `opencode.json(c)` in `%ProgramData%\opencode` (Windows), `/etc/opencode` (Linux), `/Library/Application Support/opencode` (macOS). The macOS MDM plist is NOT read. Whether managed config may set plugin `options`, and the host's own option merge across tiers, is UNVERIFIED. | research |
| 4 | Every key is mirrored in both sections EXCEPT: `handoff.nonGitTargets` (out of scope: stays as today, TODO row added), and `export.directory` / `logFile` (path values have no "stricter" order: `permissions` only, existing path validation unchanged). | user + planner |
| 5 | `permissions` merge: later tier wins, order code default < admin < global < project root file < project `.opencode` file. Admin `permissions` are org-wide defaults a project may override. Lists (`receive.allowList`) are unioned. | user (confirmed: admin `permissions` are the lowest-precedence defaults, admin `policies` are the floor) |
| 6 | `policies` merge: a policy that is not set is NOT applied. Set policies from every tier (admin, global, project) combine by "stricter wins" (`deny` > `ask` > `allow`; lower number; less verbose log level; `false` over `true`). So a project policy can only tighten. Effective value = stricter(effective `permissions` value, combined policies). | user |
| 7 | `receive.blockList` lives in `policies`, is unioned over all tiers, and a hit is an absolute `deny` before anything else (no prompt, also under client `--auto`). | user |
| 8 | New default `permissions.handoff.send` = `{ sameProject: allow, otherProjects: deny }`. BREAKING: today the default is `otherProjects: ask`. | user |
| 9 | The git "untracked and ignored" check for project grants is DROPPED. The risk is documented in the README and ADR instead. A committed project file can therefore self-grant (receive cells, allowList with public or forged ids, `crossProject`). Real boundaries: a `policies` floor in the global or admin file, the `blockList`, host policies. | user |
| 10 | Old flat keys stay accepted for one release with a warning: a flat key in the GLOBAL file maps to `permissions`; a flat key in a PROJECT file maps to the project's `policies` (tighten-only, as today). The old "pin beats allowList" rule is replaced: a project `permissions.receive.otherProjects: deny` with a listed sender means "deny except the listed senders". | planner |
| 11 | Receiver order in `decide()`: blockList hit -> `deny`; same project -> `receive.sameProject`; else allowList hit -> `allow`, else `receive.otherProjects`; then stricter with the `policies` cell; then `nonGitTargets` (unchanged). Ping-pong needs each side to list the other; one-sided: ping passes, pong refused. | user |
| 12 | The unresolvable-root fail-closed path keeps working: stricter of code default, global/admin `permissions` cell and `policies` cell; blockList still applies; no allowList substitution. | planner |
| 13 | Another session (`ses_e5d183c25ffeFauGiJcQoVxFWX`) will edit `settings.ts`, `handoff-policy.ts`, `src/plugin/index.ts` (hardcoded refusal of sensitive non-git roots). The user chose to hand off NOW with no wait, so both sessions may touch the same files: every doer runs `git status` and `git diff` on those files before editing, re-reads them, edits surgically, stages only its own files, and reports a merge conflict as `BLOCKED(env)` instead of overwriting the other session's work. | user |
| 16 | Policy always wins: a global (or admin) `policies` value is never loosened by a project `permissions` value, including a project `receive.allowList` hit. Example: global `policies.handoff.receive.otherProjects: "deny"` + project `allowList: ["A"]` = sender A is still denied. Only a `blockList` hit is stronger (always deny). | user |
| 14 | Tests run with HOME redirected; the real `~/.config/opencode/opencode.jsonc` is never changed. The admin directory needs a test seam (parameter), not a new config key. | planner |
| 15 | QA agents may run only `pnpm run typecheck`, `pnpm run test:vitest`, `pwsh scripts/lint_markdown.ps1`. Doers also run `pnpm build`. Live-host behaviour stays UNVERIFIED. | AGENTS.md |

## Config draft (mirror; every key may appear in both)

```jsonc
{
  "plugins": [{
    "package": "opencode-session-manager",
    "options": {
      "permissions": {                       // defaults; a project file may override any key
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
      "policies": {                          // floors; unset = not applied; project can only tighten
        "crossProject": { "enabled": false },
        "handoff": {
          "send": { "otherProjects": "deny" },
          "receive": { "otherProjects": "deny", "blockList": ["<id>"] },
          "maxHops": 1
        },
        "logLevel": "warn"
      }
    }
  }]
}
```

Tiers read: admin (managed dir), global `~/.config/opencode/opencode.jsonc`, project `<root>/opencode.jsonc`, project `<root>/.opencode/opencode.jsonc` (`.jsonc` else `.json` in each).

## Epic A — C:\Projects\AI\opencode-session-manager (prio HIGH)

Stop rule: if A1 needs more than a key-class table plus merge routing, report `BLOCKED(scope)`; we then switch to separate manager/policy files.

| phase | task(s) | subagent | model | prio | deps | Acceptance | parallel? |
|---|---|---|---|---|---|---|---|
| A1 | - `settings.ts`: parse `permissions` and `policies`, key-class table, merge rules 5 and 6, flat-key aliases with warnings (assumption 10), `receive.allowList` union, `receive.blockList` union, new `send` default.<br>- Keep `nonGitTargets`, `export.directory`, `logFile` behaviour.<br>- Fix header comments.<br>- Do not touch `~/.config/opencode/opencode.jsonc`. | exec | anthropic/claude-opus-5-5 | HIGH | — | Acceptance:<br>1. `pnpm typecheck` and `pnpm build` pass.<br>2. A project `permissions` value overrides global and admin `permissions`.<br>3. A set `policies` value is never loosened by any tier; an unset policy changes nothing.<br>4. Lists union across tiers.<br>5. Default send is allow / deny.<br>6. Flat keys still work: global flat = permissions, project flat = tighten-only. | no |
| A2 | - `handoff-policy.ts`: `decide()` per assumption 11, drop the pin logic, surface blockList / allowList hit in `PolicyDecision` and the audit line.<br>- Fail-closed path per assumption 12. | exec | anthropic/claude-opus-5-5 | HIGH | 1 | Acceptance:<br>1. blockList hit is `deny` before any other rule, no prompt.<br>2. allowList hit gives `allow`, then the policies floor applies.<br>3. Unknown sender + default settings is `deny`.<br>4. Unresolvable root never loosens below global / admin.<br>5. Global `policies.handoff.receive.otherProjects: "deny"` + project `allowList` containing the sender = `deny` (policy always wins).<br>6. Same with a global policy of `ask`: result `ask`, never `allow`.<br>7. `pnpm typecheck` passes. | no |
| A3 | - Admin tier reader: the three directories of assumption 3, same per-key validation, injectable directory for tests, fail soft when absent, log the file read.<br>- Feeds `permissions` (lowest precedence) and `policies`.<br>- Mark UNVERIFIED live. | exec | anthropic/claude-opus-5-5 | MEDIUM | 1, 2 | Acceptance:<br>1. An admin `policies` value cannot be loosened by global or project.<br>2. An admin `blockList` entry cannot be removed by a lower tier.<br>3. A missing or broken admin file changes nothing and logs a warning (broken: fails closed for its own keys).<br>4. No macOS plist read. | no |
| A4 | - Tests (separate session from A1-A3), in `tests/runtime/settings.test.ts`, `tests/runtime/handoff-policy.test.ts`, `tests/v2/tools-handoff.test.ts`.<br>- Cases: ping-pong matrix (both, one, none); blockList absolute incl. `--auto` simulation; unset policy not applied; policy floor tightens; global policy deny + project allowList hit = deny (policy always wins), also for ask and for an admin policy; project allowList with no policy = allow; project override of permissions; project policy tighten-only; flat-key compatibility; default send otherProjects deny; unknown project default deny; admin tier with injected dir; `crossProject` mirror; test named for the forged / cloned-repo self-grant case.<br>- Rewrite obsolete pin assertions, each with a comment why.<br>- Check the `cli.test.ts` bundle cap. | exec | anthropic/claude-sonnet-5-5 | HIGH | 1, 2, 3 | Acceptance:<br>1. `pnpm test:vitest` green, `pnpm typecheck` clean.<br>2. Every listed case has a test.<br>3. No assertion weakened without a comment. | no |
| A5 | - New `docs/adr/0009_project_receive_grants.md` (Proposed): decision, precedence, cloned-repo / forged-id risk, `--auto`, why git check dropped, supersedes ADR 0004 global-only amendment and ADR 0007 option shape, rejected alternatives.<br>- README Configuration (sections, project-file gitignore advice) and Security; `docs/TOOL_SPEC.md` line 5; `docs/handoff_permission_matrix.md`; `CHANGELOG.md` (BREAKING: send default).<br>- `TODO.md`: rows for `nonGitTargets` into sections, removal of flat keys, admin tier live verification.<br>- Do not edit `AGENTS.md`. | exec | anthropic/claude-sonnet-5-5 | MEDIUM | 1, 2, 3, 4 | Acceptance:<br>1. ADR exists, Proposed, with precedence and residual risk.<br>2. No leftover "global file only" claim for the moved keys.<br>3. `pwsh scripts/lint_markdown.ps1` passes.<br>4. CHANGELOG and TODO rows present. | no |

QA: A1 qa anthropic/claude-opus-5-5 (security logic)
QA: A2 qa anthropic/claude-opus-5-5 (security logic)
QA: A3 qa anthropic/claude-opus-5-5 (security, UNVERIFIED path read)
QA: A4 qa anthropic/claude-sonnet-5-5 (mechanical: tests, case-to-test mapping)
QA: A5 qa anthropic/claude-sonnet-5-5 (grep, lint)
Epic-end specialist: qa-security (anthropic/claude-opus-5-5)

## Preflight

Paths are inside the cwd. Admin directories are outside the cwd and read-only in the plugin code; tests use an injected temp directory. Do not run `pnpm setup:dev`, `--no-verify` or push. Stage only own files; `.cortexkit/` is not ours.

## Hand-off

After approval and commit, ONE `session_handoff` to `orchestrator` for Epic A, now, without waiting for the sensitive-non-git-roots task of session `ses_e5d183c25ffeFauGiJcQoVxFWX` (user decision).
