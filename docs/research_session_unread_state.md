# Research Report: Session Read/Unread State in OpenCode

**Date:** 2026-09-29  
**Question:** Can a plugin tool determine whether a session is unread / needs attention?  
**Method:** SQLite schema dump of `opencode.db` (read-only), Electron profile inspection, `rg -a` over the Desktop `app.asar` bundle.

---

## 1. Answer

Yes — but read state is **Desktop-client-only**. It lives in a JSON file in the
Electron profile, derived from live SSE events. Nothing is persisted in
`opencode.db`, and the CLI/TUI does not participate.

---

## 2. What the database does NOT have

Full schema of `~/.local/share/opencode/opencode.db` (22 tables:
`__drizzle_migrations, project, message, part, session, todo, session_share,
control_account, account, account_state, event_sequence, event, workspace,
session_message, data_migration, migration, permission, sqlite_sequence,
session_input, session_context_epoch, credential, project_directory`).

`session` columns:

```text
id, project_id, parent_id, slug, directory, title, version, share_url,
summary_additions, summary_deletions, summary_files, summary_diffs, revert,
permission, time_created, time_updated, time_compacting, time_archived,
workspace_id, path, agent, model, cost, tokens_input, tokens_output,
tokens_reasoning, tokens_cache_read, tokens_cache_write, metadata
```

- No `read` / `unread` / `seen` / `viewed` / `notified` / `last_viewed` column
  in **any** table.
- `session.metadata` is the only free-form slot and is unused:
  `SELECT COUNT(*) FROM session WHERE metadata IS NOT NULL` → **0**.
- `event` table has no read-type event. Observed types/counts:
  `message.part.updated.1` (767206), `message.updated.1` (238937),
  `session.updated.1` (88423), `session.created.1` (4366),
  `message.removed.1` (2997), `session.next.model.switched.1` (33),
  `session.next.agent.switched.1` (20).

---

## 3. How Desktop derives "unread"

Source: `%LOCALAPPDATA%\Programs\@opencode-aidesktop\resources\app.asar`
(146 MB, ships non-minified JS; grep with `rg -a`).

```js
const needsAttention = createMemo(() => hasPermissions() || hasQuestions())
const unread = createMemo(() =>
  needsAttention() || (notificationState()?.session.unseenCount(sessionId()) ?? 0) > 0)
```

The notification store is a persisted SolidJS store:

```js
const [store, setStore, _, ready] = persisted(
  Persist.serverGlobal(serverSDK().scope, "notification", ["notification.v1"]),
  createStore({ list: [] }))
```

Entries are appended from **live SSE events only**:

```js
serverSDK().event.listen(e => {
  if (event.type !== "session.idle" && event.type !== "session.error") return
  ...
})
```

- `session.idle` → `{type: "turn-complete", viewed: viewedInCurrentSession(...)}`;
  skipped when `session.parentID` is set (subsessions ignored).
- `session.error` → `{type: "error", session: sessionID ?? "global", error}`.
- `viewedInCurrentSession()` pre-marks the entry viewed if that session is the
  active one in an active window.
- Opening a session calls `notification.session.markViewed(sessionID)`, flipping
  `viewed: true` on all matching entries.
- Derived indices exist per **session** and per **project directory**: `all`,
  `unseen`, `unseenCount`, `unseenHasError`.
- Pruning: `MAX_NOTIFICATIONS = 500`, `NOTIFICATION_TTL_MS = 30 days`.
- Sidebar row state: `isWorking() || hasPermissions() || hasError() || unseenCount() > 0`.

---

## 4. Where it is persisted

`persisted()` on Desktop uses `platform.storage(<name>)` (IPC-backed file
store), **not** localStorage. Bundle constants:
`GLOBAL_STORAGE = "opencode.global.dat"`, `LEGACY_STORAGE = "default.dat"`;
window scope → `opencode.window.<uuid>.dat`; workspace scope →
`opencode.workspace.<slug>.<hash>.dat`.

Verified file: `%APPDATA%\ai.opencode.desktop\opencode.global.dat` (~190 KB).
Plain UTF-8 JSON, mapping storage key → JSON **string** (double-encoded).
Keys present: `notification`, `command.catalog.v1`, `server`, `open.app`,
`layout`, `layout.page`, `language`, `model`, `permission`, `review-panel-v2`.

`JSON.parse(obj["notification"])`:

```json
{ "list": [
  { "directory": "C:\\Projects\\AI\\opencode-session-manager",
    "time": 1790005502294,
    "viewed": false,
    "type": "turn-complete",
    "session": "ses_..." },
  { "directory": "...", "time": 1790005502294, "viewed": false,
    "type": "error", "session": "global",
    "error": { "name": "UnknownError", "data": { "message": "..." } } }
]}
```

At time of research: 500 entries (at cap), 15 with `viewed: false`.
`time` is epoch ms. `directory` is the workspace path — worktrees appear as
their own directories.

### Negative results

- `Local Storage/leveldb/*` and `Session Storage/*` in the Electron profile
  contain **zero** matches for `read|seen|notif|unread|badge|viewed`. Only real
  keys: `opencode-color-scheme` and
  `opencode.desktop.window.<uuid>.last-active-url`.
- Plugin source has no unread concept; `Session` in `src/runtime/types.ts` is
  `{id,title,created,updated,archived,projectId,parentId,messageCount,tokens,cost,timeArchived}`.

### Method caveat

An early `rg -i unread | Group-Object` produced a **false negative**:
PowerShell `Group-Object` is case-insensitive, so lowercase `unread` hits were
folded into an `unRead` group and misread as noise. Use `rg -a --count-matches`
and inspect raw output.

---

## 5. Implications for this plugin

Reading `opencode.global.dat` is feasible: plain JSON, read-only, no new
dependency. Constraints:

| Constraint | Impact |
|---|---|
| Desktop-only | sessions run in CLI/TUI never produce notifications |
| Live-only | only activity that happened while Desktop was **running** |
| Per-machine | not synced, not in the DB, absent on headless/CI |
| Capped | 500 entries / 30 days, silently pruned |
| Undocumented internal format | can break on any Desktop update; needs a version guard like the schema drift guard in `src/runtime/config.ts` |
| Double-encoded JSON | value under `notification` is a JSON string, not an object |
| Keyed by `directory` | maps to project scope; worktrees are distinct directories |

Two candidate designs (see [IDEA.md](../IDEA.md)):

**A. Desktop passthrough.** Read the file, join by session id, enrich
`session_list` with `unread` / `unseenCount` / `hasError` /
`source: "desktop"`. No new tool, no writes, honest about provenance. Fails
soft to `unread: null` when the file is missing or the version tag is unknown.

**B. Plugin-owned read tracking.** A plugin-owned index
`sessionId -> lastSeenUpdated` (same pattern as `src/runtime/archive.ts`),
compared against `session.updated`. Works for CLI sessions and is authoritative
for our tools, but needs a write path (`session_mark_read`) and will not match
what Desktop shows.

A combined design is possible: B as the baseline, A as an overlay when present.

**Hard requirements for either:** DB stays read-only, no schema mutations, any
new tool must be registered in `TOOL_NAMES` / `DEFAULT_TOOL_FLAGS` in
`src/runtime/settings.ts` (ADR-0004), and the Desktop file must be treated as
untrusted input.
