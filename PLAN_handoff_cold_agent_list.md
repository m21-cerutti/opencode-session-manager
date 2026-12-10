# PLAN: session_handoff cold-location agent list

## Goal

`session_handoff` must not report `Unknown agent … (none)` when `ctx.agent.list` returns an empty
list for a cold (not yet loaded) location: load the location if the V2 ctx offers a way, otherwise
retry with a bounded backoff, then fail with a distinct "list empty, retry" error.

## Assumptions

| # | Assumption | Source |
|---|---|---|
| 1 | Cause: `src/plugin/index.ts` lines 1025-1047. An empty, non-throwing `ctx.agent.list` result for a cold location falls through to `Unknown agent … (none)`. | user, research |
| 2 | An empty list never legitimately happens (built-in and global agents always exist), so empty means "not loaded yet". | research |
| 3 | The plugin source calls only `ctx.session.*`, `ctx.agent.list`, `ctx.permission.assert`, `ctx.tool.transform`; no load/warm-up call is used today. Whether `@opencode/plugin` 2.0.32 offers one is unknown. | research |
| 4 | The first `agent.list` call already triggers the lazy load but returns before it completes; a retry only waits for it. | user |
| 5 | The fake `agent.list` in `tests/v2/fake-context.ts` (line 351) always returns the same array; it needs a per-call response sequence and a call counter. | research |
| 6 | Docs naming the empty-list behaviour: `CHANGELOG.md`, `docs/TOOL_SPEC.md` (lines 522-543, error table near 1152), `docs/FEATURES.md` line 315. | research |
| 7 | `TODO.md` is modified by someone else and `.cortexkit/` is untracked: never stage them. TODO I16/I17 notes are left out. | preflight |
| 8 | Reloading the OpenCode service is reserved to the meta-agent: a live cold-directory repro against the rebuilt plugin is likely UNVERIFIED. | research (memory #33) |
| 9 | Fallback if A0 finds no load method: 6 attempts, 250 ms apart (max 1.25 s added wait; 5 sleeps). No config key. | user |
| 10 | QA agents run only `pnpm run typecheck`, `pnpm run test:vitest`, `pwsh scripts/lint_markdown.ps1`; the orchestrator runs build, full gate and commit. | user, AGENTS.md |

## Epic A — C:\Projects\AI\opencode-session-manager (prio HIGH)

| phase | task(s) | subagent | model | prio | deps | Acceptance | parallel? |
|---|---|---|---|---|---|---|---|
| A0 | Research: read the `@opencode/plugin` 2.0.32 types and docs (dev dependency under `node_modules`, plus the OpenCode V2 source if reachable). Find any `ctx` method that loads or boots a location/instance and awaits readiness (e.g. under `ctx.agent`, `ctx.location`, `ctx.session`, an instance or project API), and whether `agent.list` has a wait or refresh option. Write `tmp/research_cold_location_load.md`. Read only; no edits. | researcher | anthropic/claude-sonnet-5-5 | high | — | Acceptance: 1. The document lists every `ctx` member with a signature, taken from the actual types. 2. It states `LOAD_METHOD: <name and signature>` or `LOAD_METHOD: none`. 3. Each claim cites a file path and line. 4. The reply ends with a DONE or BLOCKED line. | no |
| A1 | Implement in `src/plugin/index.ts`. If A0 reports a load method: call it before the lookup (a failure of it is non-fatal, then lookup). Always keep the bounded empty-list retry as a backstop: constants `AGENT_LIST_ATTEMPTS = 6`, `AGENT_LIST_RETRY_DELAY_MS = 250`, sleeping only between attempts. If still empty: throw `Could not verify agent "<x>": the agent list for <dir> is empty after 6 attempts. The location may not be loaded yet; retry the handoff in a few seconds.` Unchanged: thrown-error path (`Could not verify agent …`, no retry), `Unknown agent` and subagent/hidden hint for a non-empty list, all gates before the lookup. | exec | anthropic/claude-sonnet-5-5 | high | A0 | Acceptance: 1. `pnpm run typecheck` is clean. 2. A thrown `agent.list` error is not retried and keeps its message. 3. The non-empty-list code path is textually unchanged. 4. Added wait is at most 1.25 s. 5. No new dependency or config key. | no |
| A2 | Tests (separate dispatch from A1). `tests/v2/fake-context.ts`: option `agentLists?: FakeAgent[][]` (call N returns entry N, the last repeats) and counter `agentListCalls`. `tests/v2/tools-handoff.test.ts`: (a) list empty then populated: handoff succeeds, 2 lookups, session created; (b) always empty: distinct error containing `is empty` and `retry`, no `Unknown agent`, no `(none)`, 6 lookups, `fake.created` empty (use `vi.useFakeTimers` or accept about 1.25 s); (c) non-empty list without the agent: unchanged `Unknown agent` message, 1 lookup. If A0 found a load method, add a test that it is called before the lookup and that its failure does not abort. | exec | anthropic/claude-sonnet-5-5 | high | A1 | Acceptance: 1. `pnpm run test:vitest` passes (402 existing plus the new tests). 2. Tests (a), (b), (c) assert exactly the behaviours above. 3. No existing test is weakened. | no |
| A3 | Docs: one Fixed entry in `CHANGELOG.md`; the new error plus the retry (and the load call, if any) in `docs/TOOL_SPEC.md` (near 522-543 and the error table near 1152); a one-line note in `docs/FEATURES.md` near 315. | exec | anthropic/claude-haiku-4-5 | med | A1 | Acceptance: 1. The error text matches the code exactly. 2. `pwsh scripts/lint_markdown.ps1` passes. 3. Only these three files are changed. | yes, with A2 |

QA: A0 qa anthropic/claude-sonnet-5-5 (spot-check that cited files and lines exist and `LOAD_METHOD` is backed by them)
QA: A1 qa anthropic/claude-sonnet-5-5 (diff review against Acceptance, typecheck)
QA: A2 qa anthropic/claude-sonnet-5-5 (`pnpm run test:vitest`, tests match the spec)
QA: A3 qa anthropic/claude-sonnet-5-5 (error wording matches code, markdown lint)

Epic-end specialist: none

### Orchestrator closing steps (after QA PASS)

1. Run `pnpm typecheck`, lint, `pnpm test` and `pnpm build`.
2. `git status`, then stage per file only the changed files (never `TODO.md` or `.cortexkit/`).
3. One Conventional Commit, `fix(handoff): handle empty agent list for cold locations`, body lines under 100 characters. No `--no-verify`, no push.
4. Try the cold-directory repro (agent `zzz-probe`, directory `C:\Projects\itwork` or another cold project) against the rebuilt plugin. If the host cannot load the new build without a service reload, report UNVERIFIED live.
5. Report files changed, test evidence, commit hash, and what is unverified.

## Shell rules for all subagent prompts

One simple command per shell call (no `;`, pipes, redirects, `python -c`); use the Grep tool, not shell, to search.
