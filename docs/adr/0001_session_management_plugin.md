---
id: 0001_session_management_plugin
title: Build a monolithic session-management plugin
status: Accepted
date: 2026-09-15
tags: [plugin, session-management, architecture, decision]
---

# ADR — Session Management Plugin

## Context

OpenCode users need comprehensive session management: handoff to new sessions, search/list, archive/delete, export, analyze metrics. Research identified 13 existing public solutions (plugins, MCPs, skills):

- **Handoff:** `opencode-handoff` (167★) — opens new session with draft
- **Search:** `opencode-history-search` (118★) — keyword/regex/fuzzy search
- **Export:** `opencode-convodump` (19★), `opencode-chat-export` (9★)
- **Archive/Delete:** `OpenCode-Archive-Session-Manager` (2★), `@enerjizeit/opencode-session-manager` (0★)
- **Analytics:** `opencode-telemetry` (6★)
- **Comprehensive:** `opencode-mcp` (130★, 89k dl/mo, but needs server)

See `docs/research_opencode_session_management.md` for full ecosystem analysis.

### Problems with the modular approach

1. **Platform fragility:** 
   - Archive-Session-Manager requires Python + TUI build (no Desktop)
   - opencode-mcp needs `opencode serve --port 4096` in a separate terminal
   - Some tools hardcode POSIX DB path; fail silently on Windows

2. **Hook conflicts:** Multiple plugins register on `session.idle` event. No compatibility matrix; unknown what breaks when combined.

3. **Scatter cognitive load:** Agents need to know "use X for handoff, Y for search, Z for archive". Error messages unclear when a tool isn't installed.

4. **Maintenance burden:** User must install 5+ plugins, manage their versions, debug incompatibilities.

---

## Decision

**Build a single, comprehensive OpenCode plugin (`opencode-session-manager`) that provides all 9 session-management features with zero external dependencies and no server requirement.**

| Feature | Our Tool |
|---------|----------|
| Handoff (new session w/ draft)[^handoff] | ✅ |
| Search/List (keyword, date, role) | ✅ |
| Export (Markdown, JSON) | ✅ |
| Archive/Unarchive | ✅ |
| Delete | ✅ |
| Analyze (tokens, cost, tools) | ✅ |
| Date/Role filtering | ✅ |
| Cross-project view | ✅ |
| Auto-export on idle | ✅ |

[^handoff]: As shipped, handoff no longer leaves a draft for a human to send: it
creates the session and sends the prompt in it on a resolved `provider/model`.
The row records the 2026-09-15 decision; the current contract is
[TOOL_SPEC.md — Tool 3](../TOOL_SPEC.md#tool-3-session_handoff).

**Constraints:**
- Zero external dependencies (no Python, no servers, no other plugins)
- Works on CLI (Bun) AND Desktop (Electron/Node)
- Auto-detects Windows vs POSIX DB paths at runtime
- Read-only access to OpenCode's `session`/`message`/`part` tables
- All operations synchronous, in-process

**Why monolithic over modular?**

| Criterion | Modular (5+ plugins) | Monolithic (1 plugin) |
|-----------|---------------------|----------------------|
| **Installation** | 5-10 min, 5 plugin configs | 2 min, 1 line in opencode.jsonc |
| **Dependency risk** | High (Python, server, hook conflicts) | Zero (self-contained) |
| **Platform coverage** | Fragmented (Archive=TUI-only, MCP=server) | Unified (CLI + Desktop) |
| **Windows stability** | Brittle (hardcoded POSIX paths) | Robust (auto-detect at runtime) |
| **Cognitive load** | High ("which tool for what?") | Low (9 tools in one place) |
| **Maintenance** | Maintain integrations with 5 projects | Maintain 1 project |

**Why not extend existing tools?**

- **opencode-mcp:** Comprehensive but requires a running server. Cannot use in the same OpenCode session where you're working. Overkill for our use case.
- **opencode-handoff:** Excellent for handoff, but doesn't solve search/archive/export/analytics.
- **Archive-Session-Manager:** Only tool with archive CRUD, but TUI-only, requires Python, Windows-fragile.

---

## Options Considered

| Option | Pros | Cons | Verdict |
|--------|------|------|---------|
| **Monolithic plugin** (chosen) | Single install, zero dependencies, platform-stable (auto-detect DB paths), unified CLI+Desktop, clear errors | 2k LOC to maintain, schema lock risk, may fragment ecosystem | **Chosen** |
| Modular stack (5+ plugins) | Reuse existing tools, less code | High setup friction, hook conflicts, platform fragility, Windows-brittle | Rejected |
| MCP-only solution | Works from Claude Desktop, Cursor, Zed | Requires running `opencode serve`; can't use in same session (blocker) | Rejected |
| Wait for ecosystem consolidation | Someone else does the work | Users suffer; no consolidation catalyst | Rejected |

---

## Research

**Verified through GitHub READMEs + npm downloads (2026-08-13 → 2026-09-11):**

- opencode-handoff: 167★, 1,511 dl/mo — directly solves handoff, but no archive/delete
- opencode-history-search: 118★, 772 dl/mo — read-only search, no archive/delete
- opencode-convodump: 19★, 196 dl/mo — passive export on idle, no search/archive
- Archive-Session-Manager: 2★, requires Python + TUI build (Desktop-incompatible)
- opencode-mcp: 130★, 89,608 dl/mo — comprehensive but requires separate server; can't use in the session where you're working

**Windows DB path conflict:** Archive-Session-Manager and chat-export hardcode `~/.local/share/opencode/opencode.db` (POSIX); Windows location is `%APPDATA%/ai.opencode.desktop/opencode.db`. No tool auto-detects.

---

## Consequences

### Positive

1. **Single install:** One plugin, zero config, all features.
2. **Platform stability:** Auto-detects DB path, works on Windows/macOS/Linux, CLI and Desktop.
3. **Zero dependencies:** No Python, no servers, no breaking hook conflicts.
4. **Clear error handling:** All tools native; if something fails, it's logged transparently.
5. **Maintainability:** One repo, one issue tracker, focused scope.

### Negative

1. **Code maintenance:** 9 tools + runtime = ~2k LOC. We own all of it.
2. **Feature parity:** If ecosystem tools advance faster, we need to keep up.
3. **SQLite schema lock:** We read OpenCode's native schema; if OpenCode changes it, we break.

### Risks and mitigations

- **Risk:** OpenCode changes session storage format
  - **Mitigation:** Monitor OpenCode releases; version-pin our SDK; document schema assumptions in code

- **Risk:** Ecosystem consolidates and renders this obsolete
  - **Mitigation:** Keep codebase modular (separate tools, runtime layers); license as MIT to allow upstreaming

- **Risk:** SQLite scalability (100k+ sessions in a single DB)
  - **Mitigation:** Use FTS for search; profile before optimization; document limitations in README

---

## Notes

- Implementation phases in `TODO.md`: Design → Runtime → Tools → Testing → Publish (est. 4 weeks).
- Tool spec detailed in `docs/TOOL_SPEC.md` (9 tools, API contracts, error codes).
- Feature matrix vs ecosystem (13 solutions) in `docs/FEATURES.md`.
- CLI verification: `pnpm build && opencode debug agent build --tool session_handoff`.
- Desktop verification: same tool inspection in OpenCode Electron after `pnpm build` and plugin registration.
- Database approach: ADR-0002 (`docs/adr/0002_sqlite_vs_cli_vs_api.md`) explains why SQLite direct query, not CLI or HTTP API.

---

## Revision History

| Date | Author | Change |
|------|--------|--------|
| 2026-09-15 | Team | Initial decision: monolithic plugin approved; added Options Considered table and moved rationale into Decision section for template compliance |
