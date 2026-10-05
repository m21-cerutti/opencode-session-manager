---
id: 0002_sqlite_vs_cli_vs_api
title: Query OpenCode session data via SQLite (not CLI or HTTP API)
status: Accepted
date: 2026-09-15
tags: [database, architecture, performance, reliability]
---

# ADR — SQLite Direct Query vs CLI vs HTTP API

## Context

The plugin needs to read OpenCode session data (titles, messages, tokens, timestamps, archive status). Three approaches exist:

1. **Direct SQLite query** — Read OpenCode's `opencode.db` directly
2. **CLI shell-out** — Spawn `opencode session list --format json` and parse output
3. **HTTP API** — Call the OpenCode server through `@opencode-ai/sdk` (requires a running server)

---

## Decision

**Query SQLite directly for reads. Use the CLI/SDK for the few writes that exist.**

Reads never go through the CLI or the API. Writes never go through SQLite: `opencode.db` is opened read-only, always.

---

## Rationale

### Performance & resource efficiency

| Approach | Latency | Memory | Overhead | Examples |
|----------|---------|--------|----------|----------|
| SQLite query | <10ms | 5 MB | None (in-process) | `listSessions()` in 3ms |
| CLI shell-out | 200-500ms | 15 MB | Process spawn + fork | `opencode session list` + parse |
| HTTP API | 50-200ms | 20 MB | Server process running | `opencode serve` + SDK calls |

### Reliability & platform stability

**SQLite direct:**
- ✅ Cross-platform (Windows, macOS, Linux)
- ✅ Probes a candidate list for the DB path instead of branching on `process.platform` (see D4)
- ✅ Schema-aware (knows exact table/column names, and fails loudly when they drift)
- ✅ No external process, no server
- ❌ Breaks if OpenCode changes schema — mitigated by the runtime drift guard (see D1)

**CLI shell-out:**
- ✅ Indirect (schema changes don't break parsing immediately)
- ✅ The only supported way to mutate sessions
- ❌ Slower (200-500ms per command)
- ❌ Text parsing fragile (whitespace, localization, version differences)
- ❌ Fails if `opencode` command not in PATH
- ❌ Exposes only `session list` and `session delete` (v1.18.31)

**HTTP API:**
- ✅ Works from other clients (Claude Desktop, Cursor, Zed)
- ❌ Requires a reachable server process (defeats the purpose: the user wanted in-session tools, not the opencode-mcp blocker)
- ❌ Network overhead (50-200ms)
- ❌ Server crash → tools stop working

### Feature completeness

All three approaches can read session data. SQLite is best because:
- **Real-time filters** — `session.time_archived` is directly queryable
- **Scalable search** — one indexed `LIKE` pass over `part` text instead of N CLI round-trips
- **Consistent reads** — one connection, one snapshot, no text-parse errors
- **Metrics without recomputation** — `session.cost` and the `tokens_*` columns are already aggregated by OpenCode

### Dependency footprint

**SQLite:**
- One runtime dependency: `better-sqlite3` (native bindings), with a fallback to the built-in `node:sqlite` when the native module fails to load
- The database itself already exists on the system (OpenCode ships with it)

**CLI:**
- Depends on `opencode` in PATH
- Cross-shell compatibility (bash vs PowerShell flags)

**HTTP:**
- Depends on a running OpenCode server
- Can conflict with the TUI session (the original blocker with opencode-mcp)

---

## Options Considered

| Option | Pros | Cons | Verdict |
|--------|------|------|---------|
| **SQLite direct query** (chosen for reads) | Fast (<10ms), no server, scalable, schema-aware | Schema lock risk, needs a native module | **Chosen** |
| CLI shell-out (`opencode session …`) | Indirect, the only supported write path | Slow, fragile text parsing, depends on CLI in PATH, only `list`/`delete` exist | Rejected for reads, **chosen for `session_delete`** |
| HTTP API / SDK | Works from Claude Desktop/Cursor/Zed, cleaner semantics | Requires a reachable server, network latency | Rejected for reads, accepted as the `session_delete` alternative |

## Consequences

### Positive

1. **Fast:** <10ms per query (instant for agents)
2. **No server:** the plugin works inside the same OpenCode session
3. **Path-stable:** the probe list survives both the CLI and the Desktop layout
4. **Scalable:** indexed queries handle the real 7.6 GB / 2 781-session database
5. **Schema-aware:** the drift guard names the exact missing table or column

### Negative

1. **Schema lock:** if OpenCode renames a column the plugin stops
   - **Mitigation:** the drift guard (D1) runs `PRAGMA table_info` at init and reports every missing column by name instead of failing with a raw SQL error
2. **Read-only:** archive flags cannot be written
   - **Mitigation:** a plugin-owned JSON index (D2); `session.time_archived` is still read and surfaced
3. **Native module:** `better-sqlite3` must build or ship a prebuilt binary
   - **Mitigation:** automatic fallback to `node:sqlite` (D3), logged at `warn`

### Risks and mitigations

- **Risk:** OpenCode changes the SQLite schema (major version bump)
  - **Mitigation:** the drift guard fails fast with a readable message; monitor the changelog and test against new releases

- **Risk:** Users have no OpenCode DB (corrupted or very fresh install)
  - **Mitigation:** `detectDbPath()` throws listing every path it tried and points at the `OPENCODE_DB` override

- **Risk:** DB locked by another process (concurrent OpenCode sessions)
  - **Mitigation:** SQLite handles concurrent readers; write-locking is OpenCode's problem because we only read

---

## Decisions (D1–D5, locked 2026-09-16)

Verified against the live database (`~/.local/share/opencode/opencode.db`, 7.6 GB, 2 781 sessions, 59 009 messages, 227 313 parts) and against `@opencode-ai/sdk@0.15.31` / OpenCode CLI v1.18.31.

**D1 — No schema of our own.** The plugin designs no tables. It reads OpenCode's schema and guards against drift: `inspectSchema()` runs `PRAGMA table_info` for every required table at init, and `assertSchema()` throws listing the missing tables and columns by name.

**D2 — `opencode.db` is read-only, always.** No `INSERT`, `UPDATE` or `DELETE` is ever issued.
- `session_delete` shells out to `opencode session delete <id>` or calls the SDK's `session.delete`.
- Archive/unarchive have **no write path at all** in v1.18.31 (see below), so they use a plugin-owned JSON index at `.opencode/session-archive.json`.
- `session.time_archived` is read and surfaced, never written. A session flagged archived by OpenCode itself cannot be unarchived by the plugin.

**D3 — `better-sqlite3`, opened read-only, with a `node:sqlite` fallback.** `src/runtime/sqlite.ts` loads `better-sqlite3` with `{ readonly: true, fileMustExist: true }`. If the *driver itself* fails to load (typically an Electron ABI mismatch) it falls back to the built-in `node:sqlite` `DatabaseSync` with `{ readOnly: true }` and logs a warning. A genuine database error is rethrown, never silently retried on the other driver. Under Bun the order differs; see the [2026-10-05 addendum](#addendum-2026-10-05-per-runtime-driver-order).

**D4 — Path probing, not platform branching.** First existing path wins:
1. `$OPENCODE_DB`
2. `~/.local/share/opencode/opencode.db`
3. `$XDG_DATA_HOME/opencode/opencode.db`
4. `%APPDATA%/ai.opencode.desktop/opencode.db`

The fourth entry does **not** exist on a real Windows install — that directory holds only Electron artifacts (`drafts.sqlite`, `opencode.global.dat`, `locks/`, `model.json`, `plugin-meta.json`, `prompt-history.jsonl`). It is kept last purely for future-proofing. The Windows CLI and Desktop both use path 2.

**D5 — Payloads live in JSON columns; metrics are read, not recomputed.** Message role is `json_extract(message.data, '$.role')`. Message text is the `char(10)`-joined `json_extract(part.data, '$.text')` of the parts whose `json_extract(part.data, '$.type')` is `'text'`. Search matches `session.title` plus that part text. Cost and tokens are read straight off the `session` row; the plugin never multiplies token counts by a price table.

### No archive write path exists (verified, v1.18.31)

- `opencode session --help` exposes exactly two subcommands: `list` and `delete`.
- The SDK's session routes are: Abort, Children, Command, Create, Delete, Diff, Fork, Get, Init, List, Message, Messages, Prompt, Revert, Share, Shell, Summarize, Todo, Unrevert, Unshare, Update.
- `SessionUpdateData`'s body is exactly `{ title?: string }` — there is nothing to set.
- Grepping the generated SDK types for `archiv` returns zero hits.

Hence D2's JSON index. If OpenCode later exposes an archive mutation, the index becomes a migration source and this ADR should be superseded.

---

## Implementation Details

### SQLite access strategy

- `src/runtime/sqlite.ts` — driver selection and read-only open (D3)
- `src/runtime/config.ts` — path probing (D4), `REQUIRED_COLUMNS`, drift guard (D1)
- `src/runtime/db.ts` — every query; no SQL lives outside this module
- `src/runtime/archive.ts` — the JSON index (D2)

Tests never touch the real database: `__setDb()` injects a fixture built from the schema below (`tests/tools/fixture.ts`).

**DB path detection:**
```typescript
// src/runtime/config.ts — first existing candidate wins (D4)
dbPathCandidates(); // -> [{ path, source, exists }, …]
detectDbPath();     // -> string, or throws listing every path tried
```

### Schema ground truth (verified 2026-09-16 against the live DB)

**Tables used** (OpenCode owns all of them; the plugin only reads):

- `session` — `id`, `title`, `parent_id`, `project_id`, `workspace_id`, `time_created`, `time_updated`, `time_archived`, `cost`, `tokens_input`, `tokens_output`, `tokens_reasoning`, `tokens_cache_read`, `tokens_cache_write`
- `message` — `id`, `session_id`, `time_created`, `time_updated`, `data` (JSON; `$.role` is `user` or `assistant`)
- `part` — `id`, `message_id`, `session_id`, `time_created`, `data` (JSON; `$.type` is one of `text`, `tool`, `reasoning`, `step-start`, `step-finish`, `patch`, `file`, `agent`, `compaction`; `$.text` holds text, `$.tool` the tool name)

**All `time_*` columns are UNIX epoch milliseconds.** Earlier drafts of this plugin multiplied them by 1000; that was wrong.

**Columns that do NOT exist** and were assumed by the pre-Phase-2 scaffolding: `created_at`, `updated_at`, `prompt_tokens`, `completion_tokens`, `message.role`, `message.content`, `part.type`, `part.content`.

**Canonical message query:**
```sql
SELECT m.id, json_extract(m.data, '$.role') AS role,
  (SELECT group_concat(json_extract(p.data, '$.text'), char(10))
     FROM part p
    WHERE p.message_id = m.id
      AND json_extract(p.data, '$.type') = 'text') AS txt
FROM message m
WHERE m.session_id = ?
ORDER BY m.time_created ASC;
```

**Useful indexes already present:** `session(parent_id)`, `session(project_id)`, `session(workspace_id)`, `message(session_id, time_created, id)`, `part(message_id, id)`, `part(session_id)`.

**Constraints:**
- OpenCode v1.18+ (this schema)
- Read-only access, no mutations from the plugin
- Drift is detected at init, not at query time

---

## Addendum (2026-10-05): per-runtime driver order

**Context.** With the opencode 1.18.31 CLI (embedded Bun 1.3.14), every DB-reading tool aborted the whole process inside `new Database()`: `panic(main thread): NAPI FATAL ERROR: Error::New napi_get_last_error_info`, exit 3. `better-sqlite3@13` is a Node-API 10 addon, and Bun rejected the `napi_create_reference` calls it makes at load. This is a Bun bug, fixed by [oven-sh/bun#36089](https://github.com/oven-sh/bun/pull/36089) and shipped in Bun 1.4.1; Bun 1.3.14 and 1.4.0 are affected. The abort is native, so D3's `try`/`catch` fallback never ran. Desktop (Electron/Node) was not affected.

**Decision.** D3 still holds on Node; the driver order now depends on the runtime (`src/runtime/sqlite.ts`, commit `e7a80f1`):

| Runtime (detected by `process.versions.bun`) | First choice | Fallback |
|---|---|---|
| Bun (CLI) | `bun:sqlite`, `{ readonly: true }` | `node:sqlite` |
| Node / Electron (Desktop) | `better-sqlite3` (unchanged) | `node:sqlite` |

Under Bun, `better-sqlite3` is never loaded.

**Why `bun:sqlite`.** Bun 1.3.14 has no `node:sqlite` module, so the existing fallback alone cannot serve the CLI. `bun:sqlite` is a Bun built-in, loaded through the same `createRequire` as the other drivers (invisible to the bundler), so it adds **no dependency** and needs no new ADR. Its `get()` returns `null` for "no row"; the adapter normalises that to `undefined`, as `better-sqlite3` returns. `pnpm check:bun` still confines `bun:` imports to `src/runtime/sqlite.ts`.

**Verification** (commit `e01fdb9`, opt-in live suite, `OPENCODE_LIVE=1 pnpm test:live`):

- `tests/live/bun-driver.test.ts` runs `tests/live/bun-probe.ts` under the Bun embedded in `opencode` (`BUN_BE_BUN=1`), or a standalone `bun`, against the real DB, and asserts `driver=bun:sqlite` with no panic.
- Probe L7 in `tests/live/session-handoff.test.ts` asserts that `opencode debug agent build --tool session_list` returns a result instead of crashing. It uses an isolated `XDG_CONFIG_HOME` (`tmp/live/isolated-config`) so only this checkout's `dist/` bundle loads.

---

## References

- OpenCode docs: https://opencode.ai/docs/
- SQLite performance: https://www.sqlite.org/queryplanner.html
- better-sqlite3: https://github.com/WiseLibs/better-sqlite3
- `node:sqlite`: https://nodejs.org/api/sqlite.html
- `bun:sqlite`: https://bun.sh/docs/runtime/sqlite
- Bun NAPI fix for `better-sqlite3@13`: https://github.com/oven-sh/bun/pull/36089
- ADR-0001: `docs/adr/0001_session_management_plugin.md` (why plugin > modular ecosystem)
- `TODO.md` Phase 2 — the raw ground-truth capture this ADR summarises

---

## Revision History

| Date | Author | Change |
|------|--------|--------|
| 2026-09-15 | Team | Initial decision: SQLite direct query approved; CLI/API alternatives rejected |
| 2026-09-16 | Team | Rewritten against the live schema: replaced the invented column list with ground truth, recorded D1–D5, documented that no CLI/SDK archive write path exists in v1.18.31 |
| 2026-10-05 | Team | Addendum: per-runtime driver order, `bun:sqlite` under Bun after the Bun 1.3.14 NAPI abort in `better-sqlite3@13` |
