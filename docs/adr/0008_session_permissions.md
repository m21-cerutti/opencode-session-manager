---
id: 0008_session_permissions
title: Add the read-only session_permissions tool backed by a plugin-owned JSONL store
status: Accepted
date: 2026-10-29
tags: [v2-migration, plugin-api, permissions, persistence]
---

# ADR - session_permissions tool and permission recorder

The plugin adds an 11th tool, `session_permissions`, that returns the
permission decisions of one session; because OpenCode V2 keeps no permission
history, a plugin-side recorder persists them to a JSONL file and the tool
merges that file with what the transcript shows, flagging the result as
partial when it cannot be complete.

## Context

- A new global agent, `session-retro`, runs at the end of a session. It turns
  blockers, errors and permission asks into approved edits to agents, skills
  and workflows. For the permission part it needs per-call data: which tool,
  which resource, whether the call was allowed, asked or denied, and what the
  user answered.
- Today the plugin cannot give that. `session_read_transcript` shows only the
  `error:` text of a failed tool call. `session_analyze` shows counts. An
  approved ask leaves no trace in the transcript.
- ADR 0007 fixed the plugin as ctx-only with 10 tools and "no database
  access" (every operation goes through the V2 plugin context). AGENTS.md
  adds "In-process, synchronous / no background servers". Tool 11 must
  respect these, or record an explicit exception.
- A proof of concept already exists on the branch:
  `src/runtime/permission-store-metadata.ts` (commit 6783167, tests 8bf4ab3)
  stores permission records in `session.metadata`, and an opt-in tool
  `session_permissions_probe` (env `SESSION_MANAGER_PROBE=1`) exercises it.
  Its status is described under Decision.
- Owner decision (GO): build the tool, use a hybrid data source (recorded
  events plus transcript), and flag results as partial when needed.

## Decision

- **Tool.** `session_permissions` is the 11th tool. The count goes from 10 to
  11 once implemented (status Accepted: the owner approved the exceptions on
  2026-10-29).
  - Read-only. It never prompts and never calls `ctx.permission.assert`.
  - Registered in the shared tool loop with `options: { codemode: false }`,
    like every other tool.
  - Input: optional `sessionId`; the default is the calling session. A given
    `sessionId` is validated against `^ses_[A-Za-z0-9]+$` before it is used
    in a path or a lookup.
  - Scope: the calling session's project, checked with `checkProjectAccess`
    (ADR 0004). Another project needs `crossProject.enabled` and the tool
    flag.
  - `session_permissions` must be added to `TOOL_NAMES` and
    `DEFAULT_TOOL_FLAGS` in `src/runtime/settings.ts` (default `false`), or it
    can never be granted cross-project access.
- **Recorder.** A recorder started in `setup()` collects the data the
  transcript lacks:
  - It subscribes to `ctx.event.subscribe({signal})` and records
    `permission.asked` and `permission.replied`.
  - It registers `ctx.permission.hook('evaluate')` to record decisions at
    decision time, including calls that were allowed without asking.
  - The hook is observe-only. `effect` is mutable in the payload, so the
    recorder must NEVER write it.
  - The hook only enqueues the record and returns. It never awaits file I/O,
    so a slow disk cannot delay a permission decision.
  - The recorder fails closed: any error is logged and swallowed. It never
    throws into the host and never changes a permission outcome.
  - It is the first long-lived subscription of the plugin. Its `AbortSignal`
    is aborted on shutdown.
- **Persistent store.** The permanent record is a plugin-owned JSONL file:
  `~/.local/share/opencode/session-manager/permissions/<sessionID>.jsonl`.
  - The base path comes from `os.homedir()`, never hardcoded.
  - Each line carries `ts: Date.now()` taken when the plugin received the
    item (receipt time, not the host's event time), `kind`
    (`hook`, `asked`, `replied`, `start` or `trimmed`), `sessionID`, and,
    when present, `requestID` and `callID` (`source.id`). The other fields are
    the payload: `action`, `resources` and `effect` (hook); `action`,
    `resources` and `message` (asked); `reply` (replied).
  - `resources` is stored as ONE string, `resources.join(", ")`, truncated to
    200 characters. The `message` of an `asked` line is truncated to 200
    characters too. Every comparison (joins, matching) uses the joined and
    truncated value on both sides, never the raw array.
  - A `start` line is written to a session file the first time the recorder
    sees that session in this host process. It carries `startedAt`, the time
    the recorder started (`setup()`).
  - Retention: trim threshold 256 KiB, checked with `stat` before an append.
    A trim keeps the newest lines that fit under about 128 KiB (half the
    threshold), so the next append does not trigger another trim. A line is
    bounded (two 200-character fields plus fixed fields, under 1 KiB), so the
    kept tail holds at least 128 lines.
  - Writes go through a serialized per-file write queue (reuse the `enqueue`
    pattern of the metadata PoC). The trim rewrites to `<file>.tmp` and then
    renames over the original; a rename that fails with `EPERM` or `EBUSY` on
    Windows is retried a few times, then the trim is skipped and logged.
  - Each trim writes exactly one marker line, `{ts, kind: "trimmed", dropped:
    number}` (`dropped` = number of lines removed), at the top of the new
    file. Earlier `trimmed` markers are always kept, so the marker never
    disappears. The marker becomes a partial reason (see Partial flag).
  - Writes fail closed (see Recorder).
  - **Store removal.** `store.remove(sessionID)` deletes `<sessionID>.jsonl` and
    `<sessionID>.jsonl.tmp`. It validates the id with the same pattern as the
    path (an invalid id returns `false` and touches nothing), runs through the
    same per-file queue (so it cannot race with an append or a trim), treats a
    missing file as success, and never throws (a failure is logged and
    `false` is returned). `session_delete` calls it only after the permission
    check passed and the host delete succeeded; its result never fails or
    changes the delete, and is reported as the boolean `permissionsRemoved`.
    Only the deleted target's file is removed: child sessions removed by the
    recursive delete are not listed by id, so their files stay (accepted).
    Late events: the recorder is not told about deletions, so a late
    `permission.*` event or hook call for an already deleted session can
    recreate a small file (without a `start` line, as the recorder already
    marked that session as started). Accepted: such a file is orphaned,
    bounded by the trim, and carries only a few lines.
- **Security note.** Resources (bash commands, file paths) are stored in
  plaintext. A command that contains a secret is therefore persisted on disk,
  inside the 200 characters kept. The store is user-readable only by file
  system rules; the plugin does not chmod or encrypt it. Mitigation, implemented:
  `session_delete` also removes the deleted session's `<sessionID>.jsonl` and a
  leftover `<sessionID>.jsonl.tmp` (see Store removal above). The
  `sessionID` is validated against `^ses_[A-Za-z0-9]+$` before it is joined
  into a path, so it cannot escape the store directory.
- **Metadata store PoC stays temporary.** The `session.metadata` store and
  the `session_permissions_probe` tool stay in the tree only until the owner's
  live probe (TODO.md H3). The removal decision is taken after that probe.
  They are not the production store, for these reasons:
  - Merge-versus-replace semantics of `session.update({metadata})` are
    UNVERIFIED.
  - Each update emits a durable event carrying the full metadata, so the
    event log grows O(n) with the number of records.
  - Child and fork sessions inherit the metadata.
  - The metadata is visible in `session_export`.
  - Other writers (this plugin's own hop counter, `session_notify`, other
    plugins) can race with it.
- **Exception to the ctx-only rules.** Two items of ADR 0007 and AGENTS.md
  needed the owner's confirmation; the owner accepted both on 2026-10-29:
  1. "No database access / ctx-only". The JSONL file is the first
     plugin-owned DATA store outside ctx. It is plugin-owned data OUTSIDE the
     OpenCode database, written with `node:fs`, with no new dependency. The
     plugin never reads or writes the OpenCode database. The logger
     (`~/.local/share/opencode/log/session-manager.log`) is the precedent for
     an fs write path, but it holds logs and not data the tool depends on.
  2. "In-process, synchronous / no background servers". The recorder is a
     long-lived cross-session subscription (one event stream and one hook for
     the life of the host process). It is still in-process: no server, no
     extra process, no timers beyond the write queue. But it is long-lived and
     not tied to one tool call, which the rule's wording did not anticipate.
- **Output contract** (consumed by `session-retro`):

```ts
type PermissionsResult = {
  sessionID: string;
  partial: boolean;
  partialReasons: string[];
  records: Array<{
    timestamp: number;   // ms; see Merge rules
    tool: string;        // transcript tool name when matched, else the permission action
    resource: string;    // resources.join(", "), truncated to 200 chars
    decision: "allowed" | "asked" | "denied" | "interrupted" | "failed";
    answer: "once" | "always" | "reject" | null;
    source: "event" | "transcript";
    inferred?: boolean;
  }>;
};
```

- **Merge rules.**
  - Recorded records (hook, asked, replied) win for `answer` when a
    `replied` exists. They have `source: "event"`.
  - No `replied`: a recorded record that has no `replied` (from an `asked`,
    or from a hook `ask`, with or without an `asked`) takes the transcript-row
    mapping of its matched tool part, with `inferred: true`: declined ->
    `denied`/`reject`; rule deny -> `denied`/`null`; error
    `permission.rejected` with feedback -> `denied`/`reject`; interrupted or
    location shut down -> `interrupted`/`null`; completed or failed ->
    `asked`/`always` (auto-released by an `always` reply); not terminal -> `asked`/`null`. With
    NO matched part (no `source`, or the part lies outside the compaction
    window) the record stays `asked`/`null`/`inferred: true`.
  - The transcript `interrupted` state wins over a recorded `reject`: the
    record becomes `interrupted`/`null` (closing the location rejects the
    pending requests, see Note 10).
  - Collapse: a hook `ask` record, its `permission.asked` (joined on
    `sessionID` + `source.id` + `action` + `resources`) and its
    `permission.replied` (joined on `requestID` = `asked.id`) collapse into
    ONE output record. Its `timestamp` is the `ts` of the first of them. A
    hook `allow` record is one record. A `replied` line with no `asked`
    produces no record (it has no action or resources). For records without
    `source` (a non-tool `permission.assert`) the join key is
    (`sessionID`, `action`, `resources`) only.
  - A hook `allow` and a hook `deny` record are one record each. A call can
    carry several permissions, so one call can have an `allowed` and a
    `denied` record.
  - Denial not hidden by an allow: when a matched part ended declined, rule
    deny or reject with feedback and none of the recorded records of that call
    is `denied`, the transcript row for the part is added too (for example a
    hook `allow` of one permission and an unrecorded deny of another).
  - `failed` (owner decision: its own decision value): the tool call was
    permitted and ran, then the tool errored with any error that is not a
    decline, a rule deny, a reject with feedback or an interruption.
    - A matched part that failed is treated like `completed` for a recorded
      record with no `replied` (`asked`/`always`/inferred). A recorded record
      with a `replied`, or a hook `allow`, is kept as is.
    - A matched part never adds a `failed` row (the only transcript row added
      for a matched part is the denial rule above). `failed` therefore appears
      only for a transcript-only call: no recorded record matches the part, and
      the record is `failed`/`null`, `source: "transcript"`, `inferred`
      absent, `tool` = the transcript tool name, `resource` from the input,
      `timestamp` = the part `time.created`.
    - A transcript-only call that is still `streaming` or `running` produces
      no record.
  - Matching: a transcript tool part matches EVERY recorded record whose
    `source.id` (stored as `callID`) equals the part `id`. One call can have
    several permission records, one per action and resource set. The
    transcript adds a record only when no recorded record matches the part,
    except the denial rule above (a denied part is never hidden by a recorded
    allow). A matched part is never ignored: its terminal state feeds the No
    `replied` rule above, even for a hook `ask` record.
  - A recorded record without `source` matches no part. It is kept, with
    `tool` = the permission action.
  - `tool`: the transcript tool name when a part matched, else the permission
    action. `resource`: `resources.join(", ")` truncated to 200 characters.
    For a transcript-only record, `resource` is derived from the tool `input`,
    best effort, with the same truncation.
  - `timestamp`: for a recorded record, the `ts` described above (receipt
    time). For a transcript record, the tool part `time.created`. The output
    is sorted ascending by `timestamp`. The two clocks differ (plugin receipt
    versus host part time), so the merged order is approximate; both run on
    the same machine, so the skew is small.
- **Mapping to `decision` and `answer`.**

| Origin | Evidence | decision | answer | inferred |
| --- | --- | --- | --- | --- |
| event | `asked` + `replied` `once` or `always` | `asked` | `once` or `always` | no |
| event | `asked` + `replied` `reject` | `denied` | `reject` | no |
| event | `asked` + `replied` `reject`, matched part interrupted or location shut down | `interrupted` | `null` | no (the transcript state wins) |
| event or hook | no `replied` (from an `asked`, or a hook `ask` with or without `asked`), matched part `completed` or `failed` | `asked` | `always` | yes (auto-released by an `always` reply) |
| event or hook | no `replied`, matched part `The user declined this tool call` | `denied` | `reject` | yes (for example a cascade reject: one `replied` covers several calls) |
| event or hook | no `replied`, matched part rule deny (`Permission denied:`) | `denied` | `null` | yes |
| event or hook | no `replied`, matched part error `permission.rejected` with feedback | `denied` | `reject` | yes |
| event or hook | no `replied`, matched part interrupted or location shut down | `interrupted` | `null` | yes |
| event or hook | no `replied`, matched part not terminal (still running) | `asked` | `null` | yes |
| event or hook | no `replied`, no matched part (no `source`, or part outside the compaction window) | `asked` | `null` | yes |
| hook | `evaluate` with `effect: allow` | `allowed` | `null` | no |
| hook | `evaluate` with `effect: deny` | `denied` | `null` | no |
| transcript | error `aborted`, `The user declined this tool call`, no recorded record | `denied` | `reject` | no |
| transcript | error `permission.rejected`, message starts with `Permission denied:` (rule deny) | `denied` | `null` | no |
| transcript | error `permission.rejected`, any other message (reject with feedback) | `denied` | `reject` | yes (cannot be told apart from a custom deny reason) |
| transcript | error `Tool execution interrupted` or `Interaction cancelled because the location shut down` | `interrupted` | `null` | no |
| transcript | completed tool call, no recorded record | `allowed` | `null` | yes |
| transcript | error that is none of the above (the tool ran and errored), no recorded record | `failed` | `null` | no |

- **Partial flag (mandatory).** `partial` is `true`, with one text per cause
  in `partialReasons`, when any of these holds:
  - a COMPLETED or FAILED transcript call of a permission-evaluated tool has
    no recorded record (an approved ask may be missing; both ran, so both were
    permitted);
  - the transcript window is cut by a compaction;
  - the transcript has at least one tool call (until Note 9 is checked, every
    tool counts as evaluated) and the recorder start marker is missing or later than the first transcript call
    of the session (recorder not running, or the session started before the
    plugin loaded). The marker used is the EARLIEST `startedAt` among the
    `start` lines of the file;
  - the file was ever trimmed (a `trimmed` marker exists). A trim that drops
    the `start` line also lands here, so a missing `start` line after a trim
    is already covered by this reason.

  `partial: false` is returned only when all four are clear: (a) every
  completed or failed transcript call of a permission-evaluated tool has a
  recorded record, (b) the window is not cut by a compaction, (c) the recorder start
  marker (earliest `startedAt`) predates the first transcript call, checked
  only when the transcript has at least one tool call, (d)
  the file was never trimmed. Rule (c) fails closed: when no call has a
  `time.created`, the start marker cannot be compared and `partial` is `true`
  with the reason `call times unknown`.
  Transcript-only rows for rule deny, user decline and interruption do not
  set `partial`, because the transcript shows them completely. `inferred`
  does not by itself imply `partial`. Events lost while the recorder was
  running (including a gap across a host restart) cannot be detected; they
  are covered only by rule (a).

## Options Considered

| Option | Pros | Cons | Verdict |
| --- | --- | --- | --- |
| Hybrid: JSONL recorder plus transcript, partial flag | sees approved asks; survives restart; no OpenCode DB access; `answer` is real | first long-lived subscription; one write path outside ctx; needs owner OK for the exception | Chosen |
| Transcript only | no new write path; fits ctx-only | cannot see approved asks; once/always indistinguishable; feedback-reject and custom deny look alike | Rejected |
| Events only, in memory | simple | lost on restart; no replay; blind before the plugin loads | Rejected |
| `session.metadata` store (PoC) | stays inside the ctx API; travels with the session | merge-vs-replace UNVERIFIED; O(n) durable event growth; inherited by child and fork sessions; visible in `session_export`; race with other writers | Rejected as production store; PoC kept until TODO.md H3 |
| V1 SQLite permission columns | historical data | nulled by the first V2 start; database access is forbidden (ADR 0007) | Rejected |

## Research

V2 findings for `@opencode/plugin` 2.0.32. Labels: VERIFIED = read from the
typings or upstream source; UNVERIFIED = needs a live V2 host.

- Plugin events (VERIFIED types, UNVERIFIED live delivery):
  - `ctx.event.subscribe({signal})` is an `AsyncIterable` of all events. There
    is no session filter and no replay.
  - `permission.asked` data: `{id, sessionID, action, resources[],
    source?: {type: "tool", messageID, id}, message?}`. `source.id` is the
    call id.
  - `permission.replied` data: `{sessionID, requestID, reply}` with `reply`
    one of `once`, `always`, `reject`. Join key: `requestID` = `asked.id`.
  - Both events are ephemeral and are published in upstream `permission.ts`.
    This differs from `session.idle` (issue #55358), which has no publish
    site.
  - `asked` fires only when the effect is ask. It never fires for a call that
    a rule allowed or denied.
  - An `always` reply auto-releases the other pending requests; their
    `replied` events are not published one by one. A `reject` rejects all
    pending requests of the session. Closing the location (`close()`) rejects
    pending requests.
  - The reject feedback text is lost in the event.
- `ctx.permission.hook('evaluate')` (VERIFIED type, UNVERIFIED live):
  - Payload: `{sessionID, agent?, action, resources, source, effect}` with
    `effect` one of `allow`, `deny`, `ask` (`Permission.Effect` in
    `@opencode/schema`).
  - It shows allowed, denied or asked at decision time. `effect` is mutable,
    so the recorder only reads it.
- No history API (VERIFIED): `ctx.permission` exposes list, get and reply
  (pending requests only), plus hook and assert. Persistence has to be on the
  plugin side.
- Tool parts in `ctx.session.context` (VERIFIED types):
  - `state` is `streaming`, `running`, `completed` or `error`; `time` is
    `{created, ran, completed}`; `id` is the call id. There is no permission
    field.
  - Error strings: plain reject -> `{type: "aborted", message: "The user
    declined this tool call"}`; reject with feedback -> `{type:
    "permission.rejected", message: <feedback>}`; rule deny -> `{type:
    "permission.rejected", message: "Permission denied: <action>"}`;
    interrupted -> `Tool execution interrupted` or `Interaction cancelled
    because the location shut down`.
  - Allowed, `once` and `always` are indistinguishable in the transcript.
  - The context covers only messages since the latest compaction.
- `ctx.permission.assert` reveals nothing usable for this purpose (VERIFIED).

## Consequences

- Positive: `session-retro` gets per-call permission data, including approved
  asks, with an explicit completeness flag.
- Positive: no OpenCode database access and no new dependency; the store is
  plain JSONL that a user can read and delete.
- Tool count 10 -> 11 once implemented (status Accepted: the owner approved the
  exceptions on 2026-10-29). Places to update then: README, AGENTS.md (this repo), CHANGELOG,
  `docs/TOOL_SPEC.md`, `docs/FEATURES.md`, the global `AGENTS.md`
  "Installed Capabilities" entry for `opencode-session-manager`, and the
  session-manager row of `docs/ai_capabilities.md` in the global config.
- Negative: the recorder is the first long-lived subscription of the plugin.
  It needs an `AbortSignal` wired to shutdown and a failure path that never
  reaches the host.
- Negative: two exceptions to the ctx-only rules (a `node:fs` data store, a
  long-lived cross-session subscription). The owner confirmed both on
  2026-10-29 and the status is Accepted.
- Negative: secrets in commands persist in plaintext on disk (200 characters
  per record). Mitigation: `session_delete` removes the file of the deleted
  session (not of its children, and a late event can recreate one).
- Negative: history before the plugin loaded, while events were not
  delivered, or after a trim, is reconstructed from the transcript only.
  Approved asks from that time are invisible, so `partial` stays `true`.
- Negative: until Note 9 is checked, rule (a) counts every tool as
  permission-evaluated, so a session that uses tools without a `permission`
  option may come back `partial: true` even when nothing is missing.
- Negative: `inferred` records are guesses. Feedback-reject and a custom deny
  reason cannot be told apart, and a call with no recorded record is assumed
  allowed.
- **Wording clarifications (for implementers):**
  - `timestamp` collapse: use the earliest `ts` of the hook or `asked` records
    (not replied).
  - Hook-ask/asked pairing: greedy FIFO join on `sessionID` + `source.id` +
    `action` + `resources`.
  - Duplicate transcript call IDs: first matching part wins.
  - Missing or unknown hook `effect`: ignore the line.
  - Rule (a) partial condition: counts COMPLETED and `failed` transcript calls
    that have no recorded record (the owner decided `failed` is its own
    decision value and counts like a completed call here). The reason text
    reads "completed or failed tool call(s)".
- Follow-up: implement the recorder, the store (256 KiB trim threshold,
  128 KiB kept tail, atomic trim) and the tool; add the tool to
  `src/runtime/settings.ts`; add offline tests with the fake context (the
  recorder, the store, `store.remove` and the `session_delete` removal are
  implemented and covered offline); run the owner's live probe
  (TODO.md H3) and then decide on removing the metadata PoC and
  `session_permissions_probe`.

## Notes

UNVERIFIED (needs a live V2 2.0.32 host; numbering is local to this ADR):

1. `permission.asked` and `permission.replied` are delivered to a plugin
   through `ctx.event.subscribe`, with the data shape above and the join by
   `requestID`.
2. `ctx.permission.hook('evaluate')` is called for allowed, denied and
   asked decisions, and its payload carries usable call ids (`source`).
3. `source.id` is present for a tool call made inside a Code Mode `execute`
   call, and equals the tool part `id` in `ctx.session.context`.
4. `session.update({metadata})` merges or replaces, and what size it
   tolerates (decides the fate of the metadata PoC, TODO.md H3).
5. The JSONL path `~/.local/share/opencode/session-manager/permissions/` is
   writable inside the V2 service, and `os.homedir()` there matches the
   user's home.
6. `setup()` runs once per host process, so there is a single recorder (two
   recorders would write duplicate lines).
7. Hook ordering: when the recorder's `evaluate` hook runs relative to other
   hooks, and whether the `effect` it reads is already final.
8. A `reject` reply publishes a `permission.replied` event for each pending
   request, or only for the one answered (the "no `replied`" rows rely on
   the second case).
9. `evaluate` fires for tools that have no `permission` option (this decides
   which tools count as "permission-evaluated" in partial rule (a); until
   checked, every tool counts).
10. Closing the location (`close()`) publishes a `permission.replied` event
    (with `reply: reject`) for each pending request, or none (decides
    whether the "transcript `interrupted` wins over a recorded `reject`"
    rule is ever needed).

See also: ADR 0004 (cross-project permission model), ADR 0007 (V2 port,
tool table and Notes 1-14).
