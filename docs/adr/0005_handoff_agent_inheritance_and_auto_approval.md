---
id: 0005_handoff_agent_inheritance_and_auto_approval
title: Inherit the agent on handoff
status: Accepted
date: 2026-09-29
tags: [handoff, agent, sdk]
---

# ADR - Inherit the agent on handoff

`session_handoff` resolves an `agent` the same way it already resolves `model`
— optional argument, defaulting to the caller's, hard error when unresolvable —
and validates it against the target project's agent list before the session is
created.

## Context

`session_handoff` creates a session with `session.create` and prompts it with
`session.promptAsync`. Before this ADR, it passed `model` but deliberately not
`agent`, so the new session ran on the server's default agent — a decision
[TODO.md `HANDOFF-AGENT`](../../TODO.md) (row D5) left open and which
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

## Decision

`session_handoff` gains an optional `agent` argument that mirrors `model`
exactly: when omitted it falls back to `ToolContext.agent`, and an unresolvable
agent is a hard error rather than a silent default. The resolved name is
validated against `client.app.agents()` when that endpoint is reachable and the
check is skipped when it is not, so an unreachable server degrades to today's
behaviour instead of blocking. Validation happens **before** `session.create`,
so a rejected agent leaves no orphan session. The agent is sent as `body.agent`
on `session.promptAsync` and echoed in the tool's response.

## Options Considered

### Shape of the agent argument

| Option | Pros | Cons | Verdict |
| --- | --- | --- | --- |
| Optional arg, defaults to the caller, hard error when unresolvable | Identical contract to `model`, so one rule covers both; no breaking change for existing callers | "Optional in the schema but mandatory in practice" needs documenting | **Chosen** |
| Required argument | Unambiguous in the schema | Breaks every existing caller and forces agents to name themselves | Rejected |
| Keep the status quo (no agent) | No work | A handoff from a specialised agent silently lands on the server default, which is rarely what the caller meant | Rejected |
| Optional arg with no validation | Simpler | A typo produces a confusing server-side failure *after* the session exists | Rejected |

## Research

Findings are from `opencode 1.18.31` (Bun-compiled single binary) and the
matching `@opencode-ai/plugin` / `@opencode-ai/sdk` 1.18.31 type definitions.

**`SessionPromptAsyncData.body` carries `agent?: string`.** The field is
declared in `dist/gen/types.gen.d.ts:2336` and is the only place to pass an
agent to a new session, since `session.create`'s body does not carry one.

**`ToolContext.agent` is available to tools.** Declared in
`@opencode-ai/plugin@1.18.31`, `dist/tool.d.ts`, as a string field on the
context object passed to every tool's `execute` function.

## Consequences

- `session_handoff` stops silently downgrading a specialised caller to the
  server's default agent, closing `HANDOFF-AGENT` in `TODO.md`.
- A handoff from an executor agent now lands on the same executor, not the
  server default.
- Documentation debt cleared: `README.md`, `docs/FEATURES.md` and
  `docs/TOOL_SPEC.md` previously stated the agent was deliberately not inherited;
  all three were updated in the same change.

## Notes

**Implemented in commits 037e1f0 (code) and ba9d0ef (tests).**

**Validation fails open.** The agent is validated by calling
`client.app.agents({ query: { directory: targetDirectory } })` against the
target project's directory. If the client has no `app.agents` endpoint, or the
call throws, or returns an error, or returns a non-array, validation is skipped
with a warning log and the handoff proceeds. Only a successfully fetched list
that lacks the agent is a hard error — including an empty list, which rejects
every agent. Three hard-error strings are possible: `Invalid agent "<value>":
expected a non-empty agent name` (explicit empty/whitespace), `Could not resolve
the calling session's current agent. Pass agent: "<name>" explicitly.` (no arg
and caller agent unresolvable), and `Unknown agent "<name>". Available agents:
a, b, c` (validated list lacks it). This fail-open approach means an unreachable
server does not block handoff — the agent is sent anyway.

**Filename note.** The filename `0005_handoff_agent_inheritance_and_auto_approval.md`
was kept for stability (other files link to it), but the content is now
agent-only. The auto-approval half was split out into ADR-0006.
