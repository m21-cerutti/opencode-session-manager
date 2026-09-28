# Tool Specification — opencode-session-manager

10 tools, complete session lifecycle, single plugin, all implemented in
`src/plugin/index.ts`.

This document describes what the plugin **actually does** as of 2026-09-16
(`src/plugin/index.ts`). Where a tool is still a placeholder or not yet built
it says so.

**Conventions used below:**

- Every tool returns a **JSON string** (pretty-printed, 2-space indent), not an object.
- Argument defaults are declared with zod `.default()` and applied by OpenCode's
  tool runtime. A direct `execute()` call (as in the tests) must pass them explicitly.
- Failures are returned, not thrown — see [Error handling](#error-handling).
- All timestamps in tool output are ISO 8601 strings, converted from the
  database's epoch-millisecond `time_*` columns.

---

## Project scope and settings

Tools are **scoped to the current project directory**. Whether a tool may reach
sessions belonging to *other* projects is decided by `session-manager.jsonc`
(`src/runtime/settings.ts`), never by a tool argument. Two switches must both be
on: `crossProject.enabled` and that tool's own `crossProject.tools.<tool_name>`.
Both default to `false`, so cross-project access is **denied by default**; the
only per-tool flag that ships as `true` is `session_list_projects`, which still
needs `crossProject.enabled`.

When access is denied the tool reports the canonical message:

```
Cross-project access is disabled for <tool>. Enable "crossProject.enabled" and
"crossProject.tools.<tool>" in .opencode/session-manager.jsonc (or
~/.config/opencode/session-manager.jsonc).
```

The same file holds `export.directory` (default `.opencode/exports`), the target
directory for exported transcripts — relative paths resolve against the project
directory, absolute paths are used verbatim.

See [README — Configuration](../README.md#configuration-optional) for both file
locations, the merge rule (project wins per key, `crossProject.tools` merges
entry by entry) and a fully commented example.

**Status:** the settings module and its tests are in place. Wiring the tools to
it lands in later phases, so the per-tool sections below do not yet describe
project filtering or denial behaviour.

---

## Tool 1: session_list

**Purpose:** List sessions with optional filters.

**Args:**

| Name       | Type                                | Default     | Meaning                                                      |
| ---------- | ----------------------------------- | ----------- | ------------------------------------------------------------ |
| `archived` | `boolean?`                          | —           | `true` = archived only, `false` = active only, omitted = all |
| `limit`    | `int > 0`                           | `20`        | Maximum rows                                                 |
| `offset`   | `int >= 0`                          | `0`         | Rows to skip                                                 |
| `sortBy`   | `"created" \| "updated" \| "title"` | `"updated"` | Sort field                                                   |
| `order`    | `"asc" \| "desc"`                   | `"desc"`    | Sort direction                                               |

**Returns:**
```jsonc
{
  "sessions": [
    {
      "id": "ses_abc123",
      "title": "Nightly execution plan",
      "created": "2026-09-15T10:30:00.000Z",
      "updated": "2026-09-15T14:45:00.000Z",
      "archived": false,
      "messageCount": 47,
      "tokens": 12500,   // tokens_input + tokens_output + tokens_reasoning
      "cost": "1.2345"   // string, session.cost.toFixed(4); omitted when NULL
    }
  ],
  "total": 2781,                       // total matching rows, before limit/offset
  "truncated": true                    // offset + limit < total
}
```

**Behaviour:**

1. Read the plugin's archive index (`listArchivedSessionIds()`).
2. Query the `session` table. "Archived" means `session.time_archived IS NOT NULL`
   **or** the id is in the plugin index — the SQL applies the index ids as an
   `IN (…)` / `NOT IN (…)` clause so both notions of archived filter correctly.
3. `messageCount` is a correlated `COUNT(*)` over `message`.
4. On any database error the tool returns `{ error, sessions: [], total: 0 }`.

---

## Tool 2: session_search

**Purpose:** Find sessions whose title or text content matches a query.

**Args:**

| Name    | Type                             | Default  | Meaning                                                                                                                |
| ------- | -------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------- |
| `query` | `string`                         | —        | Search string, or regex pattern when `regex: true`                                                                     |
| `regex` | `boolean`                        | `false`  | When `true`, `query` is compiled as a JS `RegExp` and tested against title/content in JS instead of SQL `LIKE` (IMPL4) |
| `fuzzy` | `boolean`                        | `true`   | **Accepted but not yet implemented**                                                                                   |
| `scope` | `"title" \| "content" \| "both"` | `"both"` | Restrict the match target: session title only, text parts only, or both (IMPL4)                                        |
| `limit` | `int > 0`                        | `50`     | Maximum sessions returned                                                                                              |

**Returns:**
```jsonc
{
  "sessions": [
    {
      "id": "ses_abc123",
      "title": "Nightly execution plan",
      "created": "…", "updated": "…",
      "archived": false,
      "messageCount": 47,
      "matchCount": 2          // number of matching *text parts* in that session
    }
  ],
  "totalSessions": 1,
  "query": "sqlite"
}
```

**Behaviour:** when `regex` is `false` (default), a single SQL pass matches
`session.title` and/or the text of every part where
`json_extract(part.data,'$.type') = 'text'` with `LIKE`, restricted to `scope`
(`title` drops the content clause, `content` drops the title clause, `both`
keeps the original combined `OR` — identical to the pre-IMPL4 query). There is
no SQLite FTS table in OpenCode's schema, so `LIKE` over the indexed `part`
table is the implementation for the non-regex path.

When `regex` is `true`, `query` is compiled with `new RegExp(query)`. SQLite has
no portable `REGEXP` operator and this plugin must run on both `better-sqlite3`
and the `node:sqlite` fallback, so instead of a custom SQL function the plugin
fetches candidate sessions (using only the `archived`/`projectId` filters),
then tests the regex in JS against `title` and/or part text per `scope`. An
invalid pattern throws and is returned as `{ error, sessions: [], query }`.

`matchCount` counts matching **parts** (0 when `scope: "title"`, since content
isn't searched), so one session can contribute several matches. Errors return
`{ error, sessions: [], query }`.

---

## Tool 3: session_handoff

**Purpose:** Produce a draft prompt so a fresh session can continue the work.

**Args:**

| Name         | Type        | Default | Meaning                           |
| ------------ | ----------- | ------- | --------------------------------- |
| `goal`       | `string`    | —       | Goal for the next session         |
| `files`      | `string[]?` | —       | Files to reference as `@file`     |
| `baseBranch` | `string?`   | —       | **Accepted but currently unused** |

**Returns:**
```jsonc
{
  "instruction": "STOP NOW",
  "message": "New session ses_abc123 created with a draft prompt. Review the draft and send it in that session when ready.",
  "sessionId": "ses_abc123",
  "draft": "Continuing work on: …\n\nFiles to load:\n- @src/auth/login.ts\n…",
  "files": ["src/auth/login.ts"],
  "goal": "Complete the authentication refactor"
}
```

When `files` is omitted the draft's file block reads `None specified`.

**Status:** implemented (IMPL2). Calls the SDK's `session.create` (scoped to
the project directory via `query.directory`, no `parentID`) to make a real,
brand-new, empty session — never `session.fork` (copies history) and never
`session.prompt` (would auto-send the draft). Returns the real `sessionId`
plus the draft text for manual review and send. `baseBranch` is accepted but
still unused.

---

## Tool 4: session_archive

**Purpose:** Mark a session archived, non-destructively.

**Args:** `sessionId: string`, `reason?: string`.

**Returns:** `{ success: true, sessionId, archivedAt, message }`.

**Behaviour:**

1. `getSession(sessionId)` — unknown id → `Session not found: <id>`.
2. Write a record into the plugin's JSON index, **not** into `opencode.db`
   (the database is opened read-only; see ADR-0002, D2).
3. Re-archiving an already-indexed session → `Session is already archived: <id>`.
4. A session OpenCode itself flagged (`time_archived` set) →
   `Session is already archived by OpenCode: <id>`.

**Index file:** `<project>/.opencode/session-archive.json` — `records` is a map
keyed by session id, so lookups are O(1):
```jsonc
{
  "version": 1,
  "records": {
    "ses_abc123": {
      "sessionId": "ses_abc123",
      "archivedAt": "2026-09-16T08:00:00.000Z",
      "reason": "Feature shipped"
    }
  }
}
```

The path can be overridden with `SESSION_MANAGER_ARCHIVE_INDEX`; otherwise it is
`<plugin directory>/.opencode/session-archive.json`.

---

## Tool 5: session_unarchive

**Purpose:** Restore a session archived by this plugin.

**Args:** `sessionId: string`.

**Returns:** `{ success: true, sessionId, restoredAt, message }`.

**Behaviour:** unknown id → `Session not found: <id>`; not archived →
`Session is not archived: <id>`; archived by OpenCode itself →
`Session was archived by OpenCode, not by this plugin: <id>. opencode.db is
read-only here, so it cannot be restored by the plugin.` Otherwise the record is
removed from the index.

---

## Tool 6: session_export

**Purpose:** Return a session transcript as Markdown or JSON.

**Args:**

| Name              | Type                   | Default      | Meaning                  |
| ----------------- | ---------------------- | ------------ | ------------------------ |
| `sessionId`       | `string`               | —            | Session to export        |
| `format`          | `"markdown" \| "json"` | `"markdown"` | Output format            |
| `includeMetadata` | `boolean`              | `true`       | Prepend session metadata |

**Returns:** `{ success: true, sessionId, format, content }` — `content` is the
rendered document as a string. **Nothing is written to disk**; the caller decides
what to do with it.

**Markdown shape:**

```markdown
---
# Nightly execution plan
**Session ID:** `ses_abc123`
**Created:** 2026-09-15T10:30:00.000Z
**Updated:** 2026-09-15T14:45:00.000Z
**Messages:** 47
**Tokens:** 12500
---

**User**

Please implement the sqlite driver

**Assistant**

Done: driver added
with a node:sqlite fallback
```

With `includeMetadata: false` the output starts directly at `**User**`.

**JSON shape:**

```jsonc
{
  "metadata": { "id", "title", "created", "updated", "archived", "messageCount", "tokens" },
  "messages": [ { "role": "user", "content": "…", "created": "…" } ]
}
```

Cost is only included when the internal `includeCost` option is set; the tool
does not expose it yet.

---

## Tool 7: session_analyze

**Purpose:** Report session metrics.

**Args:** `sessionId: string`.

**Returns:**

```jsonc
{
  "success": true,
  "sessionId": "ses_abc123",
  "totalMessages": 47,
  "tokens": {
    "total": 350,        // input + output + reasoning
    "input": 100,
    "output": 200,
    "reasoning": 50,
    "cacheRead": 10,
    "cacheWrite": 5
  },
  "cost": "$1.2345",
  "toolCalls": 2,
  "toolsUsed": ["bash", "edit"],          // sorted, distinct
  "parts": { "text": 3, "tool": 2, "reasoning": 1 },
  "durationMs": 60000,                    // last message time - first message time
  "formattedReport": "…human-readable block…"
}
```

**Behaviour:** every number is **read**, never estimated. Cost and token counts
come straight from the `session` row (`cost`, `tokens_input`, `tokens_output`,
`tokens_reasoning`, `tokens_cache_read`, `tokens_cache_write`). Tool calls are
the parts whose `$.type` is `tool`; `toolsUsed` reads `$.tool` from those parts.
`parts` is the full `$.type` histogram. There is no price table in this plugin.

---

## Tool 8: session_read_transcript

**Purpose:** Fetch a linear transcript for an agent to review.

**Args:**

| Name        | Type      | Default | Meaning                           |
| ----------- | --------- | ------- | --------------------------------- |
| `sessionId` | `string`  | —       | Session to read                   |
| `limit`     | `int > 0` | —       | Keep only the **last** N messages |

**Returns:** `{ success: true, sessionId, messageCount, transcript }`.

The transcript is messages joined by `\n\n---\n\n`, each rendered as
`[USER]\n<text>` / `[ASSISTANT]\n<text>`. A message's text is the `\n`-joined
text parts of that message, in `part.id` order.

---

## Tool 9: session_delete

**Purpose:** Permanently remove a session.

**Args:** `sessionId: string`, `force: boolean` (default `false`).

**Returns:** `{ success: true, sessionId, message }`.

**Status: placeholder.** It validates that the session exists and then returns
`"Session deleted successfully (placeholder — requires write access)"` **without
deleting anything**. Real deletion must go through `opencode session delete <id>`
or the SDK's `session.delete`, because `opencode.db` is opened read-only
(ADR-0002, D2). The `force` argument is accepted but not yet enforced.

---

## Tool 10: session_get_current_id

**Purpose:** Return the session ID of the session the agent is currently
running in.

**Args:** none.

**Returns:**
```jsonc
{
  "sessionId": "ses_abc123"
}
```

**Behaviour:** the ID comes straight from the SDK's `ToolContext` — the second
argument every tool's `execute` receives (`context.sessionID`) — never from an
environment variable and never from a separate SDK call. Confirmed from
`@opencode-ai/plugin`'s `dist/tool.d.ts`. Errors return `{ error }`, matching
the file's convention, though this tool can basically never fail.

**Status:** implemented (IMPL3).

---

## Error handling

Tools return errors as JSON rather than throwing:

- `session_list` → `{ error, sessions: [], total: 0 }`
- `session_search` → `{ error, sessions: [], query }`
- `session_handoff` → `{ error }`
- `session_get_current_id` → `{ error }`
- all others → `{ success: false, error }`

`error` is a human-readable message string; there is no error-code enum. Common
messages:

| Message                                                                                                         | Cause                                       |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `Session not found: <id>`                                                                                       | Unknown session id                          |
| `Session is already archived: <id>`                                                                             | Already in the plugin index                 |
| `Session is already archived by OpenCode: <id>`                                                                 | `time_archived` set in the DB               |
| `Session is not archived: <id>`                                                                                 | Unarchive on an active session              |
| `OpenCode database not found. Tried: …`                                                                         | Every probe path missing; set `OPENCODE_DB` |
| `OpenCode database schema at <path> is not compatible with this plugin (missing tables: …; missing columns: …)` | The drift guard fired at init               |
| `Failed to <action>: <sqlite message>`                                                                          | Any query error, also logged at `error`     |

Every failure is also emitted through the logger (below) before being returned.

---

## Configuration

### `.opencode/session-manager.jsonc`

Optional, read at plugin init from the project directory. JSONC (comments
allowed). Unknown keys are ignored; a malformed file is ignored rather than fatal.

```jsonc
{
  // Minimum level emitted. One of: "error" | "warn" | "info" | "debug".
  // Default: "info". An unrecognised value falls back to "info".
  "logLevel": "debug",

  // Optional extra append-only file sink. Off by default.
  // `true`   -> <home>/.local/share/opencode/log/session-manager.log
  // "<path>" -> used verbatim; `~` is NOT expanded, so give an absolute path.
  // Parent directories are created on first write.
  "logFile": true
}
```

The same file also carries the `crossProject` and `export` settings — see
[Project scope and settings](#project-scope-and-settings) above and
[README — Configuration](../README.md#configuration-optional). A global
`~/.config/opencode/session-manager.jsonc` is merged in as well, with the project
file winning per key.

### Environment variables

| Variable                        | Effect                                                 |
| ------------------------------- | ------------------------------------------------------ |
| `OPENCODE_DB`                   | First candidate in the DB path probe (ADR-0002, D4)    |
| `XDG_DATA_HOME`                 | Third candidate: `$XDG_DATA_HOME/opencode/opencode.db` |
| `SESSION_MANAGER_LOG_LEVEL`     | Overrides `logLevel`; env wins over the config file    |
| `SESSION_MANAGER_ARCHIVE_INDEX` | Overrides the archive index path                       |

### Logging

The primary sink is OpenCode's own log, written through the plugin client:

```ts
client.app.log({ body: { service: "session-manager", level, message, extra } });
```

It is fire-and-forget — the plugin never awaits it and never fails because of it.
When no client is available (module init, tests) the logger falls back to
**stderr**, never stdout. Values in `message` and in string `extra` fields are
truncated to 200 characters; transcript bodies, tokens and credentials are never
logged.

To read the logs:

```bash
opencode --print-logs --log-level DEBUG          # stream to stderr
rg "service=session-manager" ~/.local/share/opencode/log/opencode.log
```

---

## Notes on implementation

1. **Search:** OpenCode's schema has no FTS table, so the default (non-regex)
   path is an indexed `LIKE` over `session.title` and `part` text, scoped by
   the `scope` arg (`title`/`content`/`both`, default `both`). `regex: true`
   switches to JS `RegExp` matching over fetched candidates instead of SQL
   `LIKE` (no portable SQLite `REGEXP` operator across `better-sqlite3` and
   `node:sqlite`) — see Tool 2 (IMPL4). `fuzzy` remains a reserved argument,
   not yet implemented.
2. **Metrics:** read from the `session` row. The plugin never estimates tokens
   from message length and never applies a price table.
3. **Archive metadata:** a single JSON file, `.opencode/session-archive.json`,
   not one file per session.
4. **Handoff:** template-based; no LLM summarisation, no session creation yet.
5. **DB path:** probed, not branched on platform —
   `$OPENCODE_DB` → `~/.local/share/opencode/opencode.db` →
   `$XDG_DATA_HOME/opencode/opencode.db` → `%APPDATA%/ai.opencode.desktop/opencode.db`.
   The last candidate does not exist on a real Windows install; both the Windows
   CLI and Desktop use the second one.
