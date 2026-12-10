---
id: 0010_plugin_pin_2_5_1_and_native_archive
title: Pin @opencode/plugin to 2.5.1 and ship session_archive and session_unarchive on the native route
status: Proposed
date: 2026-12-10
tags: [v2-migration, plugin-api, archive, dependencies]
---

# ADR - Plugin pin 2.5.1 and native archive tools

The plugin raises its exact `@opencode/plugin` pin from 2.0.32 to 2.5.1 and adds
`session_archive` and `session_unarchive`, which archive through the native
`ctx.session.update({ sessionID, archived })` route and read the result back.

## Context

- ADR 0007 deferred the archive tools (TODO(SM.archive)) because the 2.0.32
  plugin API had no archive route: `SessionUpdateInput` carried only
  `sessionID`, `title`, `metadata` and `permissions`, so an `archived` field did
  not type-check, and `time.archived` was read-only. The plan was to wait for
  upstream PR #53759.
- Client 2.1.0 and later declare `archived?: boolean` in `SessionUpdateInput`;
  2.2.0 and later declare `time.archived?: number` on the session record. The
  route is therefore native on 2.5.1 and PR #53759 no longer applies.
- The installed Desktop bundles a CLI whose `resources/opencode-cli.version`
  reads 2.5.1. The version of the Desktop app itself is UNVERIFIED (the owner
  noted 2.3.x). The pin follows the CLI version because that is the host the
  plugin loads into.
- 2.5.1 depends on `effect` 4.1.0 and on `@opencode/*` 2.5.1 packages.
  `@opencode/*` and `effect` stay external in `tsup.config.ts`, so the bundle
  still shares the host's instances.
- Surfaces the plugin uses are unchanged between 2.0.32 and 2.5.1:
  `Plugin.define`, `ctx.permission.assert`, `ctx.permission.hook("evaluate")`
  and the `ctx.session.context` signature. `ToolContext` drops `cancel`, which
  the plugin does not use, and the type of `ctx.event.subscribe` changed. The
  bump needed no source edits: `pnpm typecheck` is clean and the offline suite
  passes (15 files, 1267 passed, 2 skipped).
- `ctx.session.list` exists on 2.5.1. The runtime feature check
  (`getSessionList` in `src/runtime/v2.ts`) therefore finds it, and
  `session_list`, `session_search` and `session_delete` switch on. Their live
  behaviour is UNVERIFIED.
- Constraints that stay: ctx-only plugin (ADR 0007), no database access, no SDK
  client, no HTTP call, no index file.
- `pnpm install` at the new pin needed a `minimumReleaseAgeExclude` entry,
  because 2.5.1 is newer than the configured minimum release age.

## Decision

- The exact pin is `@opencode/plugin` 2.5.1 in `package.json` (dev and peer
  dependency) and in `.opencode/package.json`.
- `pnpm-workspace.yaml` gains `minimumReleaseAgeExclude` with six exact entries:
  `@opencode/ai@2.5.1`, `@opencode/client@2.5.1`, `@opencode/plugin@2.5.1`,
  `@opencode/protocol@2.5.1`, `@opencode/schema@2.5.1` and
  `@opencode/util@2.5.1`. Only these exact versions are excluded from the
  release-age check; the owner reviews the entry (see Consequences).
- Two tools are added, `session_archive(sessionId?)` and
  `session_unarchive(sessionId?)`, sharing one function, `setArchived`, in
  `src/plugin/index.ts`. `sessionId` defaults to the calling session. The tool
  count goes from 11 to 13.
- Route: `ctx.session.update({ sessionID, archived })` and nothing else. The
  tools never send a title, and `session_rename` never archives.
- Scope: the session is read with the same project check as the other
  `sessionId` tools. Another project needs `crossProject.enabled` and the
  tool's own flag. The keys `session_archive` and `session_unarchive` are in
  `TOOL_NAMES` and `DEFAULT_TOOL_FLAGS` (`src/runtime/settings.ts`) and default
  to `false`, like `session_delete` and `session_rename`.
- Permission: archiving or unarchiving ANOTHER session calls
  `ctx.permission.assert` (action = tool name, resource = session id, metadata
  with the title, the requested state and the project id). A rejection is
  rethrown untouched. The calling session needs no prompt, so an agent can
  archive its own finished session unattended.
- Idempotence: a session already in the requested state returns success with a
  message and no update call. "Archived" means `time.archived` is set.
- Busy rule: archiving ANOTHER session is refused while it is busy. The rule is
  busy = `time.busy` is a number and (`time.idle` is not a number or
  `time.busy` > `time.idle`). The calling session is exempt, because it is busy
  while the tool runs. `session_unarchive` has no busy refusal. The meaning of
  `time.busy` and `time.idle` is taken from the 2.5.1 type documentation and is
  UNVERIFIED on a live host.
- Read-back: after the update the plugin reads the session again with
  `ctx.session.get`. If `time.archived !== undefined` does not match the
  requested state, the call returns an error instead of a success.
- Output: `{ success, sessionId, title, archived, archivedAt }`, where
  `archivedAt` is an ISO string or `null`.
- Archiving at the end of a session is the job of the `/finish` command in the
  global configuration (ticket OPE-692), not of this plugin: the tools only
  expose the operation.

## Options Considered

| Option | Pros | Cons | Verdict |
| --- | --- | --- | --- |
| Native `ctx.session.update({ archived })` on an exact 2.5.1 pin | public, typed route; no extra surface; same scoping and permission pattern as `session_rename` | needs the pin bump and a release-age exclude; live behaviour UNVERIFIED | Chosen |
| Plugin-owned index file as a fallback (V1 style) | works on any host version | a second source of truth that the host and its UI do not see; archived state would diverge | Rejected |
| Write `time.archived` in the OpenCode database | works without a route | breaks the "no database access" rule of ADR 0007; internal schema; bypasses the plugin context | Rejected |
| Call the HTTP API from the plugin | route exists on the server | needs a server URL and credentials the plugin context does not provide; full server authority; ctx-only rule | Rejected |
| Stay on 2.0.32 and cast `archived` into the update input | no bump | the host of 2.0.32 has no such route; the cast would hide that and the call would fail or be ignored | Rejected |
| Wait for upstream PR #53759 | no work now | moot: the route is native since client 2.1.0 | Rejected |

## Research

Facts used for this record (client typings of the 2.x releases and the bundled
CLI version file; the offline results are from the working tree of this
change):

- `SessionUpdateInput` on 2.0.32: `sessionID`, `title`, `metadata`,
  `permissions`. On client 2.1.0 and later it also has `archived?: boolean`.
- `SessionInfo.time` on 2.0.32: `created`, `updated`, `archived?`. On 2.2.0 and
  later `archived?: number` is documented; 2.5.1 also carries `busy` and `idle`.
- The CLI bundled with the installed Desktop: `resources/opencode-cli.version`
  contains 2.5.1.
- Offline evidence after the bump: `pnpm typecheck` clean; `pnpm test:vitest`
  15 files, 1267 passed, 2 skipped, including `tests/v2/tools-archive.test.ts`.

## Consequences

- Positive: `session_archive` and `session_unarchive` exist again, with no
  fallback and no new dependency. The index-file idea of TODO(SM.archive) is
  closed.
- Positive: `ctx.session.list` is present, so `session_list`, `session_search`
  and `session_delete` can work. The "gap" wording of ADR 0007 no longer holds
  for them on 2.5.1.
- Negative: the plugin now needs a host at 2.5.1. A host without the archive
  route fails the read-back check and returns an error rather than a false
  success.
- Negative: `minimumReleaseAgeExclude` in `pnpm-workspace.yaml` weakens the
  release-age protection for six exact versions. The owner should review it and
  remove the entry once 2.5.1 is older than the minimum release age.
- Negative: the busy rule rests on an unverified reading of `time.busy` and
  `time.idle`. A wrong reading either blocks a valid archive or allows one on a
  running session.
- Gaps that stay: `ctx.session.context` returns only the messages since the
  latest compaction (no `full` mode for transcript and export); the plugin
  context has no project list (upstream request tracked under the live-check
  task OSM-221).
- Follow-up: the owner live check (OSM-221, after a full OpenCode restart);
  `docs/TOOL_SPEC.md` and `docs/FEATURES.md` still need the two tools
  (separate follow-up).

## Notes

UNVERIFIED (needs a live OpenCode 2.5.1 host; the offline suite uses a fake
context). These notes have their own numbering; ADR 0007 Notes 1-14 and
ADR 0008 Notes stay open for the 2.5.1 host as well:

1. Busy signal: that `time.busy` and `time.idle` mean "start of the latest
   execution" and "end of the latest completed one", and that the rule
   busy = `time.busy` set and (`time.idle` absent or `time.busy` > `time.idle`)
   marks exactly the running sessions.
2. `ctx.session.list` live behaviour on 2.5.1: that the method reaches the
   plugin context, that `project` means the project id, and that
   `session_list`, `session_search` and the `session_delete` child count work.
3. Host plugin load on 2.5.1: that the bundle loads in the CLI service and in
   Desktop at this pin (ADR 0007 Note 1 repeated for the new version).
4. `ctx.session.update({ sessionID, archived })` keeps the existing metadata
   and the title (ADR 0007 Note 8 repeated for the archive route), and a
   following `ctx.session.get` already shows `time.archived`.
5. Desktop app version: the installed Desktop bundles CLI 2.5.1; the version of
   the Desktop app itself is not verified (the owner noted 2.3.x).
6. `ctx.permission.assert` prompts for the actions `session_archive` and
   `session_unarchive` on another session.

Revisit when the live check OSM-221 has run, and when 2.5.1 leaves the release
age window (remove the `minimumReleaseAgeExclude` entry).
