---
id: 0006_handoff_auto_approval
title: Auto-approve permissions for handoff sessions via plugin event hook
status: Proposed
date: 2026-09-29
tags: [handoff, permissions, settings, sdk]
---

# ADR - Auto-approve permissions for handoff sessions via plugin event hook

A new `handoff.auto` setting (default `false`) makes the plugin answer
`permission.asked` events for the sessions it created, because OpenCode's
`--auto` cannot be forwarded through the SDK.

## Context

A handoff session has **no client attached**. It is created inside the running
server and prompted asynchronously; there is no TUI and no `opencode run`
process bound to it. When such a session hits a permission configured as `ask`,
the request goes onto the server event stream and waits for somebody to answer.

The obvious fix — "pass `--auto`" — does not exist at this layer:

- `--auto` is a flag on a **client process**, not session or server state. There
  is no `auto` field on any session, config or permission type in the SDK, and
  `PermissionAction` is `"allow" | "deny" | "ask"` only.
- The server therefore never learns that the *calling* session's client is in
  auto mode, so the plugin cannot read it and cannot forward it.
- The `permission.ask` plugin hook, which would have been the clean answer, is
  declared in `@opencode-ai/plugin@1.18.31` (`dist/index.d.ts:225`) but is not
  dispatched by the 1.18.31 runtime. See [Research](#research).

What already works, accidentally: a TUI running with `permission.mode === "auto"`
approves `permission.asked` for **every** session on the server, because its
handler has no `sessionID` filter. So a user who already runs `--auto` gets
handoff auto-approval for free today. Everyone else — Desktop users, and TUI
users in normal mode — gets a handoff session that silently blocks.

The plugin currently returns only `{ tool: { ... } }` from its factory. It
registers no hooks at all, which is also why the long-standing "auto-export on
idle" ambition in [IDEA.md](../../IDEA.md) was never implemented.

## Decision

`handoff.auto` is a boolean in `session-manager.jsonc`, default `false`, merged
project-over-global like every other key. It is **config-only**: there is no
`auto` tool argument, because loosening the permission model is a policy
decision rather than a per-call one — the same stance `opencode-git-worktree`
takes for its own `auto` key.

When `handoff.auto` is true, `session_handoff` records the session id it just
created (together with the target directory, which the reply endpoint needs on a
cross-project handoff) in a module-level map. The plugin factory gains an
`event` hook that, on `permission.asked` for a recorded session id, replies
`once` via `POST /session/{id}/permissions/{permissionID}`
(`client.postSessionIdPermissionsPermissionId`, `dist/gen/sdk.gen.d.ts:381`).

In other words the plugin reimplements the TUI's auto behaviour, scoped to the
sessions it created. Three sub-decisions:

- **Reply `once`, never `always`** — matches what `--auto` does, and persists
  nothing beyond the individual request.
- **Armed until process exit** — ids are never evicted, so long-running handoff
  sessions and follow-up turns stay covered.
- **Registered before the prompt is sent** — otherwise the new session can ask
  before the plugin is listening.

## Options Considered

### Passing auto to the handed-off session

| Option | Pros | Cons | Verdict |
| --- | --- | --- | --- |
| Plugin-side `event` hook replying `once` for its own sessions | Works under Desktop and under a TUI in normal mode; scoped to sessions the plugin created; stays in-process | Plugin gains its first non-tool hook; in-memory state; the event variant is not in the v1 type union | **Chosen** |
| `permission.ask` plugin hook | Would be the intended, declarative API; no event plumbing | Not dispatched by the 1.18.31 runtime — the hook would never fire | Rejected |
| Spawn `opencode run --session <id> --auto` | Proven: this is exactly what `opencode-git-worktree` does | Contradicts this plugin's "in-process, synchronous, no servers" constraint, duplicates the worktree plugin, and would replace `promptAsync` wholesale | Rejected |
| Forward the caller's auto state | Would need no new setting | Impossible: auto is client-side state the server never sees | Rejected |
| Do nothing; rely on a TUI in auto mode | Zero code; already works for that audience | Leaves Desktop users and normal-mode TUI users with a session that blocks forever | Rejected |

## Research

Findings are from `opencode 1.18.31` (Bun-compiled single binary) and the
matching `@opencode-ai/plugin` / `@opencode-ai/sdk` 1.18.31 type definitions.
The binary claims are reproducible with `rg -a` string extraction against the
installed executable.

**`permission.ask` is declared but never dispatched.** The literal
`"permission.ask"` appears zero times in the binary as a dispatch site; the only
regex match for `permission\.ask(?!ed)` is a markdown documentation bullet.
Every hook that *is* wired appears as a quoted literal at its dispatch site —
`"chat.params"` x4, `"tool.execute.before"` x8, `"chat.message"` x1 — so
dispatch is literal-based, not generic. `"permission.asked"`, the runtime event,
appears 21 times.

**`--auto` is client-side.** The TUI's handler auto-replies when
`mode === "auto"` and applies **no `sessionID` filter**, so it approves every
session on the server; the mode is also togglable at runtime from the command
palette. The `opencode run` handler does filter to its own session set, and
without `--auto` it replies `reject` — confirming the claim in the sibling
`opencode-git-worktree` project's ADR-0002 that a non-interactive session is
inert without the flag. The Desktop client does neither; it keeps a separate
per-session `autoAccept` map resolved through session lineage.

**Event naming diverges between SDK surfaces.** The v1 `Event` union declares
`permission.updated` and `permission.replied` (`dist/gen/types.gen.d.ts:383-389`)
but not `permission.asked`; the v2 types declare `permission.asked` with its
payload under `data`, while the runtime emits it under `properties`. The plugin
`event` hook is typed against the v1 union, so this variant needs a narrowing
cast and a defensive read of `properties ?? data`.

**Reply endpoint.** `POST /session/{id}/permissions/{permissionID}` with body
`{ response: "once" | "always" | "reject" }` and an optional `query.directory`
(`dist/gen/types.gen.d.ts:2510-2522`).

## Consequences

- A handoff session can finally make progress unattended under Desktop, or under
  a TUI that is not in auto mode.
- The plugin acquires its first non-tool hook. That is a precedent: once an
  `event` hook exists, "auto-export on idle" becomes implementable on the same
  plumbing.
- **Accepted cost: this is a real permission loosening.** `handoff.auto` grants
  every non-denied permission a handoff session asks for, without a human in the
  loop. It stays `false` by default and every approval is logged.
- Known gaps, documented rather than fixed: the id map is in-memory and is lost
  on server restart; subagent sessions spawned *by* the handoff target have
  different ids and are not covered; a TUI already in auto mode may answer first,
  which is harmless but makes the plugin's reply a no-op.
- The `event` hook depends on an untyped, undocumented event variant. An upstream
  rename breaks auto-approval silently — the handoff session would simply block
  again. A version guard or a startup smoke check is follow-up work.

## Notes

**This record is `Proposed`, not implemented.** No source file has been changed.

**Blocking gate before any implementation.** The entire auto half rests on an
unverified assumption: that the plugin `event` hook actually receives
`permission.asked`. The v1 type union does not declare that variant, so its
delivery to plugins is inferred, not proven. Verify with a throwaway build whose
`event` hook logs every event type containing `permission`, trigger an `ask`
permission, and read `~/.local/share/opencode/log/`. Record the exact type
string and whether the payload sits under `properties` or `data`.

If the hook does not deliver the event, the auto half is dead as designed and
the fallback is a settings key that is reported in the response but answers
nothing — at which point this record should be revisited rather than
implemented.

**Revisit trigger.** If a future OpenCode release wires `permission.ask`, the
event-hook machinery here should be replaced by it: same behaviour, no event
plumbing, no untyped variant, and no in-memory session map.

**Implementation deferred (2026-10-05).** Blocking gate verification remains
open; no work scheduled until `permission.asked` event-hook delivery is
confirmed. Status stays `Proposed`.

**Split from [ADR-0005](0005_handoff_agent_inheritance.md).** The agent half of
the original combined record shipped independently in commits 037e1f0 and
ba9d0ef. This record contains only the auto-approval half, which remains
proposed pending the blocking gate.
