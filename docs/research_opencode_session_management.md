# Research Report: OpenCode Session Management — Plugins, MCPs, Skills, Tools

**Date:** 2026-09-15 (rev. 4 — fit-first ordering + features matrix)  
**Topic:** Solutions for OpenCode session management: open sessions with prompts, read/search sessions, transcripts, archive, delete, analyze.  
**Method:** local project files + GitHub READMEs + npm registry download API + `awesome-opencode` registry.

See [FEATURES.md](FEATURES.md) for detailed solution profiles and feature explanations.

---

## 0. Popularity Metrics — Method & Caveats

- Stars/forks read directly from GitHub repo pages on 2026-09-15. [SOURCE: https://github.com/]
- npm downloads = `last-month` point value from the official registry API, window **2026-08-13 → 2026-09-11**. [SOURCE: https://api.npmjs.org/downloads/point/last-month/]
- `awesome-opencode` registry itself has **10.2k stars / 858 forks / 504 commits** — used as the discovery source for the ecosystem. [SOURCE: https://github.com/awesome-opencode/awesome-opencode]
- Two solutions are Python/PyPI, not npm, so no comparable download figure was collected (see Gaps).

---

## I. Recapitulative Table — Ordered by Fit, then Popularity

Fit = how well it solves: open sessions with prompts, read/search, transcripts, archive, delete, analyze. Within each fit tier, sorted by ★ + downloads (descending).

**Excluded:** opencode-mem (cross-session memory, not needed), opencode-sessions (compact mode not needed).

| Tier | Name | Type | Author | ★ | npm dl/mo | Pros | Cons |
|------|------|------|--------|---|-----------|------|------|
| **1. Session Prep** | **opencode-handoff** | Plugin | joshuadavidthomas | **167** | **1,511** | **Directly solves "prepare a session for later"**: `/handoff <goal>` opens a NEW session pre-filled with an editable draft prompt + `@file` refs; ships `read_session` tool for full transcripts of prior sessions; MIT | Requires OpenCode **v1.2.15+**; one-way (no archive/cleanup); prompt quality depends on the model summarizing |
| **2. Search/Read** | **opencode-history-search** | Plugin/Tool | joeyism | **118** | 772 | Keyword + regex + fuzzy + multi-term AND search over ALL projects; date & role filters; file-modification tracking; ~500ms single-term; supports SQLite (v1.2+) and JSON (v1.1.x) | Read-only — cannot archive, delete or export; no UI, results surfaced through the agent |
| **2. Search/Read** | **opencode-telescope** | Plugin (TUI) | bojackduy | n/v | **1,054** | Telescope.nvim-style fuzzy **and semantic** finder over chat history; scopes to user asks / assistant replies / thoughts / patches; jump back to a session instantly | Star count not verified; TUI-only; overlaps heavily with opencode-history-search |
| **3. Export/Transcript** | **opencode-convodump** | Plugin | intellectronica | **19** | 196 | Zero-config auto-export: on `session.idle` writes `convos/YYYY-MM-DD-HH-mm-ss-<id>.md` with frontmatter; CC0 licence; 1-line install | Export only (no read/archive/delete); no filtering or bulk backfill documented |
| **3. Export/Transcript** | **opencode-chat-export** | MCP | jjserenity | **9** | n/a (PyPI) | 4 tools: `export_current_session` (no ID needed), `export_session`, `export_recent`, `list_sessions`; renders tool calls as collapsible `<details>`, reasoning as blockquotes, cost/token summary; also a CLI (`list`/`export`/`export-all`) | Small project (12 commits); export-only; must be enabled in the `mcp` block |
| **3. Export/Transcript** | **opencode-obsidian-export** | Plugin | (npm v1.0.0) | n/v | 217 | Writes each session into an Obsidian vault as `.md` with an agent-generated summary (goal, highlights, files touched) + manual export tool | Requires Obsidian; star count not verified; single-purpose |
| **4. Archive/Delete** | **OpenCode-Archive-Session-Manager** | Plugin | OllyJohnston | **2** | n/a | The only tool with a full archive CRUD surface: `/archive_list`, `/archive_search`, `/archive_view`, `/archive_unarchive`, `/archive_delete`; global view across all workspaces; `--confirm` guard | Requires Python in PATH; **TUI build only** (no Electron Desktop); **on Windows use CMD, not PowerShell**; direct SQLite (bypasses SDK) |
| **4. Archive/Delete** | **OpenCode Session Manager (GUI)** | Web app | WillyWillsMedia | **2** | n/a | Visual browse/rename/delete, **drag & drop sessions between projects**, undo (Ctrl+Z), global + in-conversation search, Check&Repair, Orphan Scanner, 4 themes; run with `uvx`, no clone | 11 commits, 2★; separate web server on `:8765`; outside the agent loop |
| **4. Archive/Delete** | **@enerjizeit/opencode-session-manager** | Plugin | EnerJizeIT | **0** | 269 | Natural-language `sm_*` tools; pin/unpin with "Pinned Guarantee" auto-restore; backup/restore with a versioned envelope; `session.idle` auto-cleanup with retention; CLI-first (no raw SQL) | 0★ (unproven); upgrades need a manual `rm -rf ~/.cache/opencode/packages/...`; no transcript export |
| **5. Analytics** | **opencode-telemetry** | Plugin | agostinilabsrl | **6** | 307 installs/mo | **Best fit for "analyze old sessions"**: passively logs every session to local SQLite (tokens, tool calls, skills, per-turn cost), rolls costs up across orchestrator→child chains, ships an `octm` CLI so reports cost zero model tokens; no cloud, no message bodies stored | Very new/low adoption; analytics only — no archive/delete/transcript |
| **6. Comprehensive** | **opencode-mcp** | MCP | AlaeddineMessadi | **130** | **89,608** | Largest surface: 80 tools / 10 resources / 6 prompts, **20 session tools** (create, list, fork, share, abort, revert), multi-project `directory` param, works from Claude Desktop/Cursor/Zed/etc. | Needs a running `opencode serve` on port 4096; version-coupled to SDK 1.18.31; overkill if you only want archive/delete |
| **6. Comprehensive** | **opencode-mcp** | MCP | nosolosoft | **15** | n/a (PyPI) | Simple 6-tool surface incl. `opencode_continue_session` and `opencode_export_session` (JSON); Python 3.10+; MIT | Only 1 commit; `list_sessions`/`import_session`/`get_stats` still on the v2.0 roadmap (not shipped) |
| **7. Utility** | **restore-opencode-archived-session** | Skill | Pans0020 | n/v | n/a | Tiny, no install footprint: `/learn @Pans0020/restore-opencode-archived-session`; sets `time_archived` to NULL | Single operation; raw DB write; star count not verified |
| **7. Utility** | **opencode-session-overview** | Plugin (Paseo) | Paseo | n/v | n/a | Read-only live pane: session ID, usage, context window, tasks, loaded skills/commands, subagents | Requires the **Paseo** host (0.8.0 agent SDK), not stock OpenCode; read-only |

`n/v` = not verified; `n/a` = not applicable (not published on npm).

---

## II. Features Wanted — Coverage Matrix

See [FEATURES.md](FEATURES.md) for the full matrix with 13 solutions and 12 features.

User core requirements: open sessions with prompts, read/search, transcripts, archive, delete, analyze.

**Key observations:**
- **opencode-handoff** is the only solution that directly solves "prepare session for later work"
- **opencode-history-search** is the only read-only search tool with date/role filtering
- **opencode-convodump** is the only zero-config auto-export
- **opencode-telemetry** is the only analytics-focused solution
- **opencode-mcp** covers the most features (7/12) but requires a running server
- **Archive-Session-Manager** is the only dedicated archive/delete CRUD tool

**Recommended minimal stack** (covers 8/12 features):
1. `opencode-handoff` → prepare + transcript read
2. `opencode-history-search` → search + filtering
3. `opencode-convodump` → auto-export
4. `opencode-telemetry` → analyze
5. `Archive-Session-Manager` → archive/delete (optional, requires Python + TUI)

---

## III. Facts (grouped, ordered by popularity within group)

### Built-in OpenCode session system (baseline)

- Sessions are discrete conversation units with message history, token usage, cost accounting and optional summaries. [SOURCE: https://deepwiki.com/opencode-ai/opencode/5.2-session-management]
- Auto-compaction fires at **95%** of the model context window; a dedicated summarizer agent runs and token counts are reset. [SOURCE: https://deepwiki.com/opencode-ai/opencode/5.2-session-management]
- TUI: **Ctrl+A** lists/switches sessions, **Ctrl+N** creates one. [SOURCE: https://deepwiki.com/opencode-ai/opencode/5.2-session-management]
- Resume from CLI: `opencode -s <session-id>`. [SOURCE: https://libraries.io/npm/opencode-obsidian-export]
- Storage: SQLite. Archived sessions carry a `time_archived` value. [SOURCE: https://github.com/OllyJohnston/OpenCode-Archive-Session-Manager]
- DB location differs per platform: **Windows `%APPDATA%/ai.opencode.desktop/opencode.db`**, Linux/macOS `~/.local/share/opencode/opencode.db`. [SOURCE: https://github.com/jjserenity/opencode-chat-export]
- Schema used by exporters: `session`, `message`, `part` tables; "current session" = highest `time_updated`. [SOURCE: https://github.com/jjserenity/opencode-chat-export]
- Format changed across versions: OpenCode **v1.2+** uses SQLite, **v1.1.x** used JSON files. [SOURCE: https://github.com/joeyism/opencode-history-search]

### Top solutions (detailed profiles in FEATURES.md)

- **opencode-handoff** — `/handoff <goal>` opens NEW session with editable draft + `read_session` tool
- **opencode-history-search** — keyword/regex/fuzzy search, date/role filters, ~500ms single-term
- **opencode-convodump** — auto-export on `session.idle`, writes Markdown, CC0 license
- **opencode-telemetry** — passive SQLite log (tokens, cost, tools), `octm` CLI for reports
- **opencode-mcp (AlaeddineMessadi)** — 80 tools, 20 session tools, requires server
- **Archive-Session-Manager** — only CRUD tool (`/archive_list`, `/archive_search`, `/archive_delete`)

---

## IV. Gaps

1. Windows SQLite DB path unresolved — some tools hardcode POSIX path, may fail on Windows.
2. No plugin compatibility matrix documented (multiple `session.idle` hooks).
3. No session templates or environment snapshots (prepare a session before conversation exists).
4. No session → worktree bridge (automated conversion).
5. No custom session metadata/tags (beyond title/directory search).
6. No scheduler-assistant integration (nightly archival/backup).
7. **Deletion safety:** `--confirm` only, no soft-delete/trash/recovery window.
8. No Web/GUI interface (OpenCode Session Manager GUI is standalone web app, not integrated).
9. No fork merge-back or fork-comparison mechanism (opencode-sessions fork mode).
10. Star counts not verified: opencode-telescope, opencode-obsidian-export, restore-archived-session, opencode-session-overview, all runners-up.
11. PyPI download stats not collected (opencode-chat-export, opencode-mcp/nosolosoft).

---

## V. Known Conflicts

### Windows DB path

- `opencode-chat-export` auto-detects: `%APPDATA%/ai.opencode.desktop/opencode.db` (Windows) vs `~/.local/share/opencode/opencode.db` (POSIX).
- Archive-Session-Manager and GUI manager document POSIX path only → may fail on Windows.
- **Unresolved on Windows workstations.**

### Plugin hook collisions on `session.idle`

Multiple plugins register hooks on the same event. Compatibility unknown:

- `opencode-convodump` (auto-export)
- `opencode-telemetry` (cost tracking)
- `@enerjizeit/opencode-session-manager` (auto-cleanup)

Install one at a time and test before combining.

### Popularity vs. Fitness disagreement

- **opencode-mcp:** 89,608 downloads (via `npx -y` invocation), 130★, but least portable (needs server)
- **opencode-handoff:** 1,511 downloads, 167★, directly solves primary use case
- **opencode-history-search:** 772 downloads, 118★, read-only but essential for search

---

## VI. Source Index

| URL | Topic |
|-----|-------|
| https://github.com/joshuadavidthomas/opencode-handoff | opencode-handoff (167★) |
| https://github.com/joeyism/opencode-history-search | opencode-history-search (118★) |
| https://github.com/intellectronica/opencode-convodump | opencode-convodump (19★) |
| https://github.com/jjserenity/opencode-chat-export | opencode-chat-export (9★, MCP) |
| https://github.com/agostinilabsrl/opencode-telemetry | opencode-telemetry (6★) |
| https://github.com/OllyJohnston/OpenCode-Archive-Session-Manager | Archive-Session-Manager (2★) |
| https://github.com/WillyWillsMedia/OpenCode-Session-Manager | GUI manager (2★) |
| https://github.com/EnerJizeIT/opencode-session-manager | @enerjizeit (0★) |
| https://github.com/AlaeddineMessadi/opencode-mcp | opencode-mcp (130★, MCP) |
| https://github.com/awesome-opencode/awesome-opencode | Ecosystem registry (10.2k★) |
| https://deepwiki.com/opencode-ai/opencode/5.2-session-management | OpenCode sessions baseline |
| https://opencode.ai/docs/custom-tools/ | Custom tools guide |
| https://opencode.ai/docs/skills/ | Skills guide |
