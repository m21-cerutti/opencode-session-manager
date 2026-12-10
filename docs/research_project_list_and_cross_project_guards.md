# Research Report: Project List for Plugins and Cross-Project Session Guards

> Note (updated): tool names/counts refreshed to the current set (session_notify, 11 tools).

**Date:** 2026-10-20  
**Questions:**
1. Was a "list projects" API for plugins already proposed in the OpenCode issues, and is it a good idea?
2. Why was `session_list_projects` dropped (ADR 0007), and should it come back?
3. Which settings guard cross-project access (list projects, read/search other projects' sessions), and are they enough?

**Method:** `gh` issue/PR search on `anomalyco/opencode`, npm/unpkg inspection of `@opencode/plugin` 2.0.32 / 2.1.0 / 2.1.1 typings, local reading of ADR 0004/0006/0007, `src/runtime/settings.ts`, `src/runtime/scope.ts`, `src/plugin/index.ts`, `.gitignore`, one live tool check on host `opencode v2.1.0`, and a critical-thinker review (session `ses_ea62a2633ffejE3L4hjRuv9zk6`).

---

## 1. Short answers

1. **No existing proposal.** Searches found no issue or PR that asks for a project domain (`ctx.project`) in the plugin context. It is a good, small request if framed as "make the plugin API match the server".
2. **Do not restore `session_list_projects` now.** The only local way is to derive projects from `ctx.session.list()`, which is partial and rests on an unverified assumption. Postpone until a live check passes or upstream ships `ctx.project.list`.
3. **Guards exist but have a hole.** Two switches (`crossProject.enabled` and `crossProject.tools.<tool>`) default to off, but the **project-level settings file can enable them** (project wins on merge). A repo can therefore grant itself cross-project reads. This is the urgent finding.

---

## 2. Why `session_list_projects` was dropped (ADR 0007)

- The plugin became V2-only and ctx-only (`Plugin.define`; no SDK client, no SQLite, no `Service.discover()` fallback).
- The 2.0.32 plugin `Context` has no project domain. Members: location, agent, session, permission, tool, event, storage, worktree (and others, none about projects). `SessionDomain` had no `list` at that time.
- Alternatives rejected in the ADR: server client fallback (full server authority, drift) and a read-only SQLite reader (OD-8).
- Result: 10 tools remain (current: 11 with `session_permissions` added per ADR 0008, Accepted). `crossProject.tools.session_list_projects` is now an unknown key: it is warned about and ignored. `TOOL_NAMES` in `src/runtime/settings.ts` holds 11 tools, all defaulting to `false`.
- Related drops: `move_directory` (native `session.move`), archive/unarchive (deferred).

## 3. Upstream findings (verified 2026-10-20)

### 3.1 Versions

| Item | Value |
|---|---|
| Host in this session | `opencode v2.1.0` |
| `@opencode/plugin` on npm | 2.0.32 (2026-10-16), 2.1.0 (2026-10-20), **2.1.1** (2026-10-20, latest) |
| Pin in this repo | 2.0.32 exact |

The "known gaps" in `AGENTS.md` and `README.md` (no `ctx.session.list`, no archive route) are **stale**:

- PR #56264 "expose session list" is **merged** (2026-10-17). `SessionDomain` in 2.1.1 includes `list` with inputs `search`, `archived`, `directory`, `project`, `parentID`, `order`, `limit`, `cursor`, returning `{data, cursor}`.
- PR #53759 "restore session archiving" is **merged** (2026-10-19): `PATCH /api/session/:id {archived}`, `GET /api/session?archived=`. `update` is in `SessionDomain`, so archiving may be reachable through `ctx.session.update` (UNVERIFIED).
- Live check: our `session_list` returned 3 sessions plus a cursor on host 2.1.0.

### 3.2 Project API

- The **server** has it: `GET /api/project` (`project.list`, query `archived`) and `PATCH /api/project/:projectID`. `Project.Info` holds id, canonical, vcs, name, icon, commands, time {created, updated, active, archived}, sandboxes.
- The **plugin context** (2.0.32, 2.1.0, 2.1.1) has **no** project domain. It only exposes `ctx.location.project` for the current project.

### 3.3 Issue search

No issue or PR requests a project list or project domain for plugins. Closest related items:

| Ref | State | Relevance |
|---|---|---|
| #44155 | open | Expose session list and get in the Effect plugin API (parent of the merged work) |
| #56230 | closed (dup of #44155) | Session list/search for plugins; mentions this plugin |
| #43517 | closed (stale) | Read-only persisted session history; says the host should enforce project/directory/auth boundaries |
| #36116 | closed | Define V2 plugin API for server metadata |
| #45549 | open | Cross-project session event bus for plugins |
| #54863 | open | Indexed cross-session transcript search |
| #51416 | open | Expose LSP to plugins (style example of an "expose X" request) |
| #31932, #37763, #35581 | closed | TUI cross-project session picker / projects command |

The bot dedupes aggressively and asks for concrete use cases. A new request should link #44155 and #36116.

### 3.4 Workaround without upstream API

Page `ctx.session.list()` with no `project` filter and group by `projectID` and `location.directory`. Limits: only projects with sessions; no names, no `time.active`, no archived flag; O(sessions) pages; **depends on an unverified assumption** that an unfiltered list crosses projects (ADR 0007 note 13).

---

## 4. Is a project list a good idea? (critical-thinker verdict)

**Upstream request (A): yes, small and read-only.**

- Ask: `ctx.project.list({ archived? })` and `ctx.project.get({ projectID })`, returning `Project.Info`. No `update`.
- Use cases: dashboards showing projects with zero sessions or archived ones, a handoff target picker, avoiding O(n) paging.
- The privacy objection is weak: unfiltered `session.list` already exposes every `projectID` and directory. A project list adds names, zero-session projects, the archived flag and `time.active`.
- Do not block local work on this. Acceptance is uncertain.

**Local tool (B): postpone.** Low value (the caller usually knows its `projectId`; `session_get_current_id` exists) and depends on unverified behaviour. If shipped anyway:

- Output `source: "derived-from-sessions"` and `complete: false`.
- Cap pages (like `countDescendants`) and return `truncated`.
- Group by `projectID` with a set of directories.
- Default flag **`false`** (not V1's `true`: paths reveal client and repo names). It still needs `crossProject.enabled`.
- Bump the pin to 2.1.x first.

---

## 5. Current guards (inventory)

| Layer | Behaviour | Source |
|---|---|---|
| Scope | Tools act on the calling session's project by default | `src/runtime/scope.ts` `checkProjectAccess` |
| Switch 1 | `crossProject.enabled` (default `false`) | `settings.ts` |
| Switch 2 | `crossProject.tools.<tool>` for 11 tools (default `false`): session_list, session_search, session_handoff, session_export, session_analyze, session_read_transcript, session_delete, session_rename, session_notify, session_permissions | `settings.ts` `TOOL_NAMES` |
| Files | Global `~/.config/opencode/session-manager.jsonc` and project `<dir>/.opencode/session-manager.jsonc`; **project wins per key** (`mergeCrossProject`, ~line 261); settings load from the **caller's** directory | `settings.ts`, `scope.ts` |
| Parsing | Fail-closed: a parse error discards the file; unknown keys warn | ADR 0004 |
| Selection | A `projectId` argument selects a target but never grants access | ADR 0004 |
| Mutations | `session_delete`, `session_notify`, renaming ANOTHER session call `ctx.permission.assert` | `src/plugin/index.ts` |
| Unprompted | `session_handoff` (same agent) and renaming the calling session never prompt | ADR 0006 |
| Reads | list/search/read_transcript/export/analyze: settings gate only, no prompt | `src/plugin/index.ts` |
| No flag | `session_list_projects` has no flag (tool removed) | ADR 0007 |

Accepted residual risks from ADR 0004: existence oracle (different messages for "not found" vs "wrong project"), tolerant parse in the logger.

---

## 6. Risks found (critical-thinker)

| ID | Risk | Severity |
|---|---|---|
| R1 | **A repo can grant itself cross-project access.** A cloned or hostile repo ships `.opencode/session-manager.jsonc` with `enabled: true` and all flags on. An agent steered there (for example by README injection) can list, read, export and analyze other projects' transcripts with no prompt. The agent can also write that file itself (the per-directory cache only delays the effect). | **Critical** |
| R2 | **Injection through a transcript leads to unprompted `session_handoff`**, creating a session in another directory with an attacker's prompt. `session_notify` is asserted; handoff is not. | High |
| R3 | **Secrets spread via cross-project export**: written into the target repo's tree; `.opencode/exports/` is not in `.gitignore` (only `.opencode/session-archive.json` is). | High |
| R4 | Export path is controlled by the target repo (`export.directory` may be absolute; fixed filename, `wx` write). | Medium |
| R5 | A derived project list is partial/wrong, O(n), and silently scoped if the unfiltered list does not cross projects. | Medium |
| R6 | Possible bypass through `cursor` or `parentID` (cursor may not stay bound to the `project` filter). | Medium (UNVERIFIED) |
| R7 | Existence oracle (accepted in ADR 0004). | Low |
| R8 | Upstream request closed as a duplicate. | Low |
| R9 | No audit trail for cross-project reads. | Medium |

Assumptions checked: caller-side enforcement is true (A4); "settings gate is trusted config" is false (A3); "cross-project exports are safe" is false (A7); unfiltered list crossing projects (A2), cursor bound to filter (A5) and pin-vs-runtime drift (A6) are unverified.

---

## 7. Recommended guards

Blocking:

1. **Only the global file can enable cross-project access.** The project file may only narrow; log a warning if it tries to enable.
2. **`permission.assert` on cross-project `session_handoff` and `session_export`.** Same-project handoff stays unprompted (ADR 0006 intact).

Recommended:

3. Optional global `crossProject.allowProjects: string[]` (ids or directories; empty means any once enabled).
4. Structured audit line per cross-project call: tool, caller project, target project, session id, bytes; no content.
5. Size cap on `read_transcript` and `export` output, with a truncation notice.
6. Cross-project exports go to the **caller's** export directory (or temp), never into the target's tree. Add `.opencode/exports/` to `.gitignore`.
7. Post-filter listed sessions by the resolved `projectID` (about one line; closes R6 without relying on server behaviour).
8. One message, "not found or not accessible", for the existence oracle.

Not worth doing: regex redaction of transcripts (false safety) and a prompt on every cross-project read (friction; revisit if permission rules can pre-approve).

Host-side notes (outside the plugin):

- Deny agent writes to `session-manager.jsonc` in the opencode permission config if edit permission reaches `~/.config/opencode`.
- Settings are cached per directory: a change to the global file needs a restart. Document it.
- `session_rename` must send `{title}` only, so it can never toggle `archived`.

---

## 8. Blueprint

| Step | Action | Gate |
|---|---|---|
| 1 | Live check: does unfiltered `ctx.session.list` cross projects (A2)? Does a cursor keep its project filter (A5)? | Blocks step 5 |
| 2 | Security patch: guards 1, 2, 6, 7, 8 above, `.gitignore`; update ADR 0004/0007; tests (project file cannot enable; mismatched returned session is dropped) | vitest |
| 3 | Bump `@opencode/plugin` pin to 2.1.x; typecheck + vitest; refresh "known gaps" in README/AGENTS/ADR 0007 | typecheck + tests clean |
| 4 | File the upstream request (read-only `project.list`/`get`, `archived` filter), link #44155 and #36116 | none |
| 5 | Optional derived `session_list_projects` (flag `false`, marked partial); switch to `ctx.project.list` if it lands | Step 1, user request |
| 6 | Audit log and size caps (guards 4, 5) | none |

---

## 8b. Live check (2026-10-20, host `opencode v2.1.0`, HTTP API only)

Run with `opencode api GET "/api/session?..."` (query string in the path; `--param` is ignored). This exercises the server route that PR #56264 says `ctx.session.list` mirrors. It does **not** go through the plugin context.

| Check | Result |
|---|---|
| Unfiltered list crosses projects (A2) | **True.** First 100 sessions covered 6 projects (one project held 85 of them). |
| Project filter | Works with `project=<id>` (100 sessions of that project only). |
| Cursor stays bound to the `project` filter (A5) | **False.** A cursor taken from an unfiltered query, used with `project=X`, still returned all projects. A cursor taken from a project-A query, used with `project=B`, returned project A. The cursor overrides the filter, so an LLM-supplied `cursor` could bypass `resolveListProject`. |
| `GET /api/project` | Returns about 50 projects with `canonical`, `vcs`, `time`, `sandboxes`. |

Consequence for a derived project list: the first 100 sessions exposed 6 projects out of about 50, so deriving the list needs paging through every session, and it still lacks names, flags and zero-session projects. `GET /api/project` is the proper source, which supports the upstream request (A).

## 8c. Security fix applied (uncommitted)

Implemented by exec-opus after the live check (214 vitest tests pass, typecheck clean):

- Only the global settings file can enable cross-project access; a project-file `true` is ignored with a warning.
- Cross-project `session_export` and `session_handoff` call `permission.assert` (handoff asks after create, before the prompt is sent; rejection removes the new session).
- Cross-project exports go to the caller's export directory.
- `session_list` / `session_search` drop sessions whose `projectID` differs from the resolved project (`filteredOut` count).
- One "not found or not accessible" message for missing and foreign sessions.
- `.gitignore` ignores `.opencode/exports/`; ADR 0004 amendment and ADR 0007 notes 13/14 updated.

Not done: audit log, size caps, `allowProjects` allowlist (steps 6 and guard 3 of the blueprint), pin bump to 2.1.x, upstream issue.

## 9. UNVERIFIED

- Unfiltered `ctx.session.list` crosses projects and its `cursor` overrides `project`: verified only on the HTTP API, **not** through the plugin context.
- The new `permission.assert` prompts (cross-project export/handoff) appear as intended on a live host.
- `ctx.session.update` accepts `archived`.
- Permission rules can pre-approve `permission.assert` calls (affects unattended use).
- Behaviour of `session_search` and `session_delete` on host 2.1.0 (not exercised).
- Everything else that needs a live V2 host (ADR 0007 notes 1-13).

## 10. Doc drift to fix (needs owner approval)

`session_list_projects` is still mentioned in: README.md (lines 19, 34, 139, 271), AGENTS.md (line 8), CHANGELOG.md, docs/FEATURES.md:58, docs/TOOL_SPEC.md (Tool 11, V1 stale), TODO.md (D7, I15). The global `~/.config/opencode/session-manager.jsonc` may still list retired keys (TODO.md I15).
