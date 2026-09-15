---
id: 0001_monolithic_vs_ecosystem
title: Build a monolithic session-management plugin instead of integrating 5+ ecosystem solutions
status: Accepted
date: 2026-09-15
tags: [plugin, session-management, architecture, decision]
---

# ADR — Monolithic Session Management Plugin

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
| Handoff (new session w/ draft) | ✅ |
| Search/List (keyword, date, role) | ✅ |
| Export (Markdown, JSON) | ✅ |
| Archive/Unarchive | ✅ |
| Delete | ✅ |
| Analyze (tokens, cost, tools) | ✅ |
| Date/Role filtering | ✅ |
| Cross-project view | ✅ |
| Auto-export on idle | ✅ |

**Constraints:**
- Zero external dependencies (no Python, no servers, no other plugins)
- Works on CLI (Bun) AND Desktop (Electron/Node)
- Auto-detects Windows vs POSIX DB paths at runtime
- Read-only access to OpenCode's `session`/`message`/`part` tables
- All operations synchronous, in-process

---

## Rationale

### Why monolithic over modular?

| Criterion | Modular (5+ plugins) | Monolithic (1 plugin) |
|-----------|---------------------|----------------------|
| **Installation** | 5-10 min, 5 plugin configs | 2 min, 1 line in opencode.jsonc |
| **Dependency risk** | High (Python, server, hook conflicts) | Zero (self-contained) |
| **Platform coverage** | Fragmented (Archive=TUI-only, MCP=server) | Unified (CLI + Desktop) |
| **Windows stability** | Brittle (hardcoded POSIX paths) | Robust (auto-detect at runtime) |
| **Cognitive load** | High ("which tool for what?") | Low (9 tools in one place) |
| **Error messages** | "Tool X not installed?" | Transparent (all tools native) |
| **Maintenance** | Maintain integrations with 5 projects | Maintain 1 project |
| **Contribution** | Hard (coordinate across 5 repos) | Easy (one repo, one issue tracker) |

### Why not extend existing tools?

- **opencode-mcp:** Comprehensive but requires a running server. Cannot use in the same OpenCode session where you're working. Overkill for our use case.
- **opencode-handoff:** Excellent for handoff, but doesn't solve search/archive/export/analytics.
- **Archive-Session-Manager:** Only tool with archive CRUD, but TUI-only, requires Python, Windows-fragile.

### Why not wait for ecosystem consolidation?

The ecosystem exists today and is fragmented. Users are stuck choosing between incomplete solutions or complex multi-plugin setups. Building this plugin now:
1. Solves the immediate need
2. Serves as a reference implementation for the ecosystem
3. Can be deprecated later if a better consolidated solution emerges

---

## Consequences

### Positive

1. **Single install:** One plugin, zero config, all features.
2. **Platform stability:** Auto-detects DB path, works on Windows/macOS/Linux, CLI and Desktop.
3. **Zero dependencies:** No Python, no servers, no breaking hook conflicts.
4. **Clear error handling:** All tools native; if something fails, it's logged transparently.
5. **Maintainability:** One repo, one issue tracker, focused scope.
6. **Composability:** If opencode-telemetry is installed, we use its metrics; else we estimate. If future tools appear, we can integrate them later.

### Negative

1. **Code maintenance:** 9 tools + runtime = ~2k LOC. We own all of it.
2. **Feature parity:** If ecosystem tools advance faster, we need to keep up.
3. **SQLite schema lock:** We read OpenCode's native schema; if OpenCode changes it, we break.
4. **Ecosystem fragmentation risk:** Instead of using ecosystem plugins, we fork the problem into our own codebase.

### Risks and mitigations

- **Risk:** OpenCode changes session storage format
  - **Mitigation:** Monitor OpenCode releases; version-pin our SDK; document schema assumptions in code

- **Risk:** Ecosystem consolidates and renders this obsolete
  - **Mitigation:** Keep codebase modular (separate tools, runtime layers) so features can be extracted if needed; license as MIT to allow upstreaming

- **Risk:** SQLite scalability (100k+ sessions in a single DB)
  - **Mitigation:** Use FTS for search; profile before optimization; document limitations in README

---

## Alternatives Considered

### Option A: Modular stack (5+ plugins)
- **Pros:** Reuse existing tools; less code to maintain
- **Cons:** High setup friction, hook conflicts, platform fragility (see Context)
- **Why not:** Users get frustrated with "why doesn't X work with Y?"

### Option B: MCP-only solution
- **Pros:** Could be used from Claude Desktop, Cursor, Zed
- **Cons:** Requires a running `opencode serve` in separate terminal; can't use in same session; not native to OpenCode
- **Why not:** Defeats the purpose (users want in-session tools)

### Option C: Wait for ecosystem consolidation
- **Pros:** Someone else does the work
- **Cons:** Users suffer in the meantime; no catalyst for consolidation
- **Why not:** We can solve the problem now

---

## Implementation Notes

**Phase 2 — Design:**
- [ ] Finalize 9 tool signatures (TOOL_SPEC.md)
- [ ] Design SQLite schema for archive metadata
- [ ] Design Markdown/JSON export formats
- [ ] Plan search semantics (keyword, regex, fuzzy, date/role)

**Phase 3 — Runtime:**
- [ ] DB driver (read sessions/messages/parts)
- [ ] Archive manager (in-memory index)
- [ ] Config parser
- [ ] Transcript exporter
- [ ] Search engine
- [ ] Metrics aggregator

**Phase 4 — Tools:**
- [ ] Implement 9 tools

**Phase 5 — Testing:**
- [ ] Unit tests (runtime)
- [ ] CLI verification
- [ ] Desktop verification
- [ ] Feature parity tests
- [ ] Performance tests (100+ sessions)
- [ ] Windows path detection

**Phase 6 — Publish:**
- [ ] npm publish
- [ ] Wire into global config
- [ ] Announce

**Timeline:** ~4 weeks (1 week design, 1 week runtime, 1 week tools, 1 week testing/publish)

---

## References

- Research: `docs/research_opencode_session_management.md`
- Tool spec: `docs/TOOL_SPEC.md`
- Feature comparison: `docs/FEATURES.md`
- OpenCode docs: https://opencode.ai/docs/
- Ecosystem plugins:
  - https://github.com/joshuadavidthomas/opencode-handoff (handoff)
  - https://github.com/joeyism/opencode-history-search (search)
  - https://github.com/intellectronica/opencode-convodump (export)
  - https://github.com/OllyJohnston/OpenCode-Archive-Session-Manager (archive)
  - https://github.com/AlaeddineMessadi/opencode-mcp (comprehensive MCP)

---

## Research

Full ecosystem analysis: `docs/research_opencode_session_management.md`.

Verified through GitHub READMEs + npm downloads (2026-08-13 → 2026-09-11 window):
- opencode-handoff: 167★, 1,511 dl/mo — directly solves handoff, but no archive/delete
- opencode-history-search: 118★, 772 dl/mo — read-only search, no archive/delete
- opencode-convodump: 19★, 196 dl/mo — passive export on idle, no search/archive
- Archive-Session-Manager: 2★, requires Python + TUI build (Desktop-incompatible)
- opencode-mcp: 130★, 89,608 dl/mo — comprehensive but requires separate server; can't use in the session where you're working

Windows DB path conflict: Archive-Session-Manager and chat-export hardcode `~/.local/share/opencode/opencode.db` (POSIX); Windows location is `%APPDATA%/ai.opencode.desktop/opencode.db`. No tool auto-detects.

## Notes

- Implementation phases in `TODO.md`: Design → Runtime → Tools → Testing → Publish (est. 4 weeks).
- Tool spec detailed in `docs/TOOL_SPEC.md` (9 tools, API contracts, error codes).
- Feature matrix vs ecosystem (13 solutions) in `docs/FEATURES.md`.
- CLI verification: `pnpm build && opencode debug agent build --tool session_handoff`.
- Desktop verification: same tool inspection in OpenCode Electron after `pnpm build` and plugin registration.

## Revision History

| Date | Author | Change |
|------|--------|--------|
| 2026-09-15 | Team | Initial decision: monolithic plugin approved |

