---
id: 0005_handoff_agent_inheritance
title: Inherit the agent on handoff
status: Accepted
date: 2026-09-29
tags: [handoff, agent, sdk]
---

# ADR - Inherit the agent on handoff

`session_handoff` resolves an `agent` the same way it already resolves `model`
— optional argument, defaulting to the caller's, hard error when unresolvable —
and validates it against the target project's agent list before the session is
created. Only primary-capable, visible agents are valid targets, and a failed
lookup blocks the handoff.

## Context

`session_handoff` creates a session with `session.create` and prompts it with
`session.promptAsync`. Before this ADR, it passed `model` but deliberately not
`agent`, so the new session ran on the server's default agent — a decision
[TODO.md D5](../../TODO.md) left open and which
[docs/TOOL_SPEC.md](../TOOL_SPEC.md) documented as intentional.

Two facts make inheritance cheap:

- `SessionPromptAsyncData.body` accepts `agent?: string`
  (`@opencode-ai/sdk@1.18.31`, `dist/gen/types.gen.d.ts:2336`).
- `ToolContext` already exposes the calling session's agent as `agent: string`
  (`@opencode-ai/plugin@1.18.31`, `dist/tool.d.ts`), so no extra SDK round-trip
  is needed to learn it.

Nothing else is blocking. The v1 `session.create` body is only
`{ parentID?, title? }`, so the agent cannot be preset at creation time — it has
to ride on the prompt, which is exactly where `model` already rides.

One fact constrains which agents may be inherited: a caller can itself be a
**subagent** (an executor or researcher). A subagent, like a hidden agent, is not
meant to be the agent of a fresh top-level session, so inheriting the caller's
name blindly is wrong for exactly those callers.

## Decision

`session_handoff` gains an optional `agent` argument that mirrors `model`:

1. **Resolution.** `args.agent` (trimmed) wins; when omitted it falls back to
   `ToolContext.agent` (trimmed). An explicit empty or whitespace-only value is a
   hard error and never falls back to the caller's agent. An unresolvable caller
   agent is a hard error, not a silent default. These pure input checks run right
   after the `handoff.maxHops === 0` check and before the message history is
   read, so bad input costs nothing.
2. **Validation.** The resolved name is validated against
   `client.app.agents({ query: { directory: targetDirectory } })` — the agent
   list of the project the new session will live in — **before**
   `session.create`.
3. **Valid targets.** A valid handoff target is a fetched entry with
   `mode !== "subagent"` and `hidden !== true` (`primary`, `all` and an unset
   `mode` are valid). This applies to inherited and explicit agents alike:
   subagent and hidden agents are never valid handoff targets.
4. **Fail closed.** If the lookup throws, rejects, or answers `{ error }`, the
   handoff is refused: the agent could not be verified. Validation is skipped
   (fail open) in exactly two narrow cases: the client has no `app.agents`
   function (debug log), or the response `data` is not an array (warning log).
5. **Send.** The agent is sent as `body.agent` on `session.promptAsync` and
   echoed as `agent` in the tool's response.

## Options Considered

### Shape of the agent argument

| Option | Pros | Cons | Verdict |
| --- | --- | --- | --- |
| Optional arg, defaults to the caller, hard error when unresolvable | Same resolution rule as `model`, so one rule covers both; existing callers that pass `title` and `prompt` keep working from a primary agent | Behaviour changes for existing callers: the default agent is now inherited, and a subagent caller that omits `agent` now gets a hard error (see Consequences) | **Chosen** |
| Required argument | Unambiguous in the schema | Breaks every existing caller and forces agents to name themselves | Rejected |
| Keep the status quo (no agent) | No work | A handoff from a specialised agent silently lands on the server default, which is rarely what the caller meant | Rejected |
| Optional arg with no validation | Simpler | A typo produces a confusing server-side failure *after* the session exists | Rejected |

### Validation policy

| Option | Pros | Cons | Verdict |
| --- | --- | --- | --- |
| Fail closed on lookup error; fail open only when the endpoint or list is absent | An unverifiable agent never creates a session; the two fail-open cases are structural (nothing to check against), not transient | A flaky agent lookup blocks a handoff | **Chosen** |
| Fail open on any lookup problem | A handoff never blocks on the lookup | A transient error silently disables the whole guard, and an unvalidated agent can leave an orphan session | Rejected |
| Accept any agent found in the list | Simplest rule | Lets a subagent or hidden agent through, though neither is meant to run as the agent of a fresh top-level session | Rejected |

## Research

Findings are from `opencode 1.18.31` (Bun-compiled single binary) and the
matching `@opencode-ai/plugin` / `@opencode-ai/sdk` 1.18.31 type definitions.

**`SessionPromptAsyncData.body` carries `agent?: string`.** The field is
declared in `dist/gen/types.gen.d.ts:2336` and is the only place to pass an
agent to a new session, since `session.create`'s body does not carry one.

**`ToolContext.agent` is available to tools.** Declared in
`@opencode-ai/plugin@1.18.31`, `dist/tool.d.ts`, as a string field on the
context object passed to every tool's `execute` function.

**Agent entries carry `mode`.** The SDK's `Agent` type
(`dist/gen/types.gen.d.ts`, `export type Agent`) declares
`mode: "subagent" | "primary" | "all"`. The v1 SDK types do not declare `hidden`
(the v2 types declare `hidden?: boolean`); the plugin reads `hidden` defensively
as an optional field and treats an absent `mode` or `hidden` as valid.

**Observed on a live server** (opt-in live suite, probe L1, `opencode 1.18.31`).
`client.app.agents` entries carry `name`, `mode` (`primary`, `subagent` or
`all`), `hidden` and `native`. `hidden` is `true` on the hidden built-ins
(`compaction`, `summary`, `title`), `null` on user-config agents, and **absent**
on `plan`, `build`, `explore` and `general`. The plugin's `hidden !== true` test
therefore matches the real data: `null` and absent both count as visible.

**`session.promptAsync` with an unknown agent** (probe L6, same version, bypassing
the plugin). The call answers HTTP `204` with no synchronous error, and **no
message is recorded** in the session. The failure surfaces only later, as a
`session.error` event (`Agent not found: "<name>". Available agents: …`). This
closes the earlier open verification: the server gives the caller no signal at
send time, so validating **before** `session.create` is required, not optional,
and the two fail-open cases can indeed leave a created session whose prompt fails
silently.

**Inheritance** was verified through a probe plugin that echoes
`ToolContext.agent` from `opencode debug agent <name> --tool …`, then a handoff
with that exact `context.agent` and no `agent` argument: the new session's first
user message runs as it.

## Consequences

- `session_handoff` stops silently downgrading a specialised primary caller to
  the server's default agent, closing D5 in `TODO.md`.
- **Breaking, for a subagent caller.** An executor, researcher or any other
  subagent that omits `agent` now gets a hard error and must pass a primary
  agent explicitly (for example `agent: "build"`). The earlier statement that a
  handoff from an executor agent lands on the same executor is **superseded for
  subagents**: a subagent is never a valid target, so it cannot land on itself.
  It holds only for a primary-capable, visible caller.
- **Default changed for everyone else.** A caller that omitted `agent` used to
  get the server default; it now gets its own agent. Callers that relied on the
  server default must pass it explicitly.
- **New hard errors** (all create nothing): unresolvable caller agent, empty
  explicit agent, unknown agent, subagent or hidden agent, and a failed agent
  lookup. Exact strings are in the Notes.
- **No orphan session from a rejected agent, whenever the list was fetched.**
  Validation runs before `session.create`, so an agent the list rejects never
  leaves a session behind. This guarantee does not hold in the two fail-open
  cases (no `app.agents` on the client, or non-array `data`): there an
  unvalidated agent is sent, and if the server rejects it after
  `session.create` the session exists (confirmed by the live probe in Research:
  the server reports it only through a later `session.error` event).
- **Availability cost.** Because a failed lookup is fatal, an unreachable or
  erroring agent endpoint now blocks handoff. Accepted: an unverifiable agent
  is treated as an unusable one.
- Documentation debt cleared: `README.md`, `docs/FEATURES.md` and
  `docs/TOOL_SPEC.md` previously stated the agent was deliberately not inherited;
  all three were updated in the same change.

## Notes

**Implemented in commits 037e1f0 (code), ba9d0ef (tests), 30b09f8 (fail
closed on lookup errors, subagent and hidden agents rejected) and b8c09e8
(cross-project decided by project id, error text polish). Verified against a live
server in 1149f0d (opt-in live suite, `tests/live/`).**

**Validation lookup.** The agent is validated by calling
`client.app.agents({ query: { directory: targetDirectory } })` against the
target project's directory. Outcomes:

- lookup throws, rejects, or returns `{ error }`: hard error `Could not verify
  agent "<name>": agent lookup failed (<detail>).`;
- client has no `app.agents`: skipped, debug log, handoff proceeds;
- `data` is not an array: skipped, warning log, handoff proceeds;
- list fetched: the agent must be a valid target. An empty list, or one with no
  valid target, rejects every agent and prints `(none)` as the available list.
  Malformed entries (no string `name`) are ignored.

**Hard-error strings.** Five agent-specific errors:

- `Invalid agent "<value>": expected a non-empty agent name` (explicit
  empty/whitespace);
- `Could not resolve the calling session's current agent. Pass agent: "<name>"
  explicitly.` (no arg, caller agent unresolvable);
- `Unknown agent "<name>". Available agents: a, b` (not in the fetched list);
- `Agent "<name>" cannot be used for a handoff: it is a subagent or hidden
  agent. Available agents: a, b` (listed but not a valid target);
- `Could not verify agent "<name>": agent lookup failed (<detail>).`

`Available agents` names only valid targets, or `(none)` when there is none.
Two optional suffixes follow the list, always in this order:

1. ` (checked against the agents of <targetDirectory>)`, only when the target is
   a **genuinely different project**. That is decided by project id
   (`resolveProjectScope` reports `crossProject: true` only when the target id
   differs from the caller's), never by comparing paths. An explicit `projectId`
   equal to the caller's own project shows no note; its lookup directory is the
   project's main `project.worktree` (see **Target directory** below).
2. `. Pass agent: "<name>" explicitly.` (a period before it), only when the agent
   was inherited rather than passed **and** at least one valid agent exists.
   With `(none)` the hint is omitted: there is nothing to pass.

For example, an inherited agent in the same project reads
`Unknown agent "x". Available agents: a, b. Pass agent: "<name>" explicitly.`

**Target directory (2026-10-05).** Whenever the scope resolves to a project,
same-project (including a call from a linked git worktree) or cross-project, the
target directory is that project's main `project.worktree`; the caller's
spelling is kept when it already is the main worktree. This supersedes the
earlier behaviour, where a same-project handoff used the caller's own directory.
The agent validation above runs against that directory, as do the `baseBranch`
checks and `session.create`. Only an unscoped call (the directory belongs to no
project) keeps the caller's directory. Decision, error strings and rationale:
[ADR-0004, linked-worktrees
correction](0004_cross_project_permission_model.md#correction--linked-worktrees-2026-10-05).

**Live verification.** Probes L1 (field shapes), L5 (inheritance) and L6
(`promptAsync` with an unknown agent) in `tests/live/session-handoff.test.ts` ran
against `opencode 1.18.31`; the results are in Research. The suite is opt-in
(`OPENCODE_LIVE=1 pnpm test:live`) and is not part of `pnpm test`.

**Related finding (resolved 2026-10-05).** With the opencode 1.18.31 CLI
(embedded Bun 1.3.14), DB-reading tools crashed the whole process
(`NAPI FATAL ERROR`, exit 3), for example `session_list` and `session_handoff`;
`session_get_current_id` worked and Desktop was fine. Root cause: a Bun bug with
the Node-API 10 addon `better-sqlite3@13`. Fixed in commit `e7a80f1`: under Bun
the plugin opens the database with `bun:sqlite` and never loads
`better-sqlite3` (see the
[ADR-0002 addendum](0002_sqlite_vs_cli_vs_api.md#addendum-2026-10-05-per-runtime-driver-order)).
Probe L7 now asserts that the CLI runs `session_list` without crashing, and
`tests/live/bun-driver.test.ts` asserts the `bun:sqlite` driver under the
embedded Bun.

**Split from the original combined record.** Auto-approval of handed-off
sessions lives in [ADR-0006](0006_handoff_auto_approval.md).
