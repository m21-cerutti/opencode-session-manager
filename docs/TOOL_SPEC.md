# Tool Specification — opencode-session-manager

9 tools, complete session lifecycle, single plugin. Signatures and behaviors.

---

## Tool 1: session_handoff

**Purpose:** Prepare a new session for future work.

**Signature:**
```typescript
session_handoff(
  goal: string,                    // e.g., "Add dark mode toggle"
  files?: string[],                // e.g., ["src/components/App.tsx", "src/styles/theme.css"]
  baseBranch?: string              // e.g., "main" (default: HEAD)
): {
  sessionId: string,               // New session ID
  draft: string,                   // Editable prompt draft
  instruction: "STOP NOW"          // Caller stops; new session takes over
}
```

**Behavior:**
1. Summarize current session (conversation → context + decision log)
2. Analyze `files[]` if provided; embed `@file` refs in draft
3. Generate continuation prompt: "Continuing work from session {sourceId}. Goal: {goal}. Files loaded: ..."
4. Open NEW session with prompt as editable draft (not auto-sent)
5. Return instructions to caller: "User reviews/edits the draft in the new session. You can stop now."

**Example prompt:**
```
User: I need to pause and come back to this later. Use session_handoff to prepare for next time.
AI: /session_handoff "Complete the authentication refactor" files=["src/auth/login.ts", "src/auth/provider.ts"]
→ New session opens with draft prompt. You review it, hit send when ready.
```

---

## Tool 2: session_search

**Purpose:** Find sessions by keyword, regex, or fuzzy matching.

**Signature:**
```typescript
session_search(
  query: string,                   // "dark mode" or "^feat:.*toggle" (regex)
  options?: {
    regex?: boolean,               // Use regex instead of keyword search (default: false)
    fuzzy?: boolean,               // Fuzzy matching (default: true)
    scope?: "all" | "current",     // "all" = global; "current" = this project (default: "all")
    filter?: {
      after?: string,              // ISO 8601 or "7 days ago", "today", "2024-01"
      before?: string,             // ISO 8601 or relative
      role?: "user" | "assistant", // Filter by message author
    }
  }
): {
  sessions: Array<{
    id: string,
    title: string,
    created: string,               // ISO 8601
    updated: string,
    archived: boolean,
    projectId: string,
    messageCount: number,
    matchCount: number,            // Matches in this session
  }>
  totalMatches: number,
  duration_ms: number,
}
```

**Behavior:**
1. Parse query: if `regex: true`, compile as RegExp; else use keyword or fuzzy matcher
2. Search `message` table for matches in content, titles, tool invocations
3. Apply filters: date range, role, archived status
4. Return sorted by relevance (keyword match count first)

**Example:**
```
User: Find all sessions about error handling from last month.
AI: /session_search "error" filter={role: "assistant", after: "2024-08-01", before: "2024-08-31"}
→ Returns 12 sessions with "error" in assistant messages, Aug 2024
```

---

## Tool 3: session_list

**Purpose:** List all sessions with optional filtering.

**Signature:**
```typescript
session_list(
  options?: {
    project?: string,              // Project name or ID (default: current)
    scope?: "active" | "archived" | "all",  // (default: "active")
    orderBy?: "created" | "updated" | "messageCount",  // (default: "updated" desc)
    limit?: number,                // Max results (default: 100)
  }
): {
  sessions: Array<{
    id: string,
    title: string,
    created: string,
    updated: string,
    archived: boolean,
    projectId: string,
    messageCount: number,
    tokens: number,
    cost: number,                  // Estimated cost (if tracked)
  }>,
  total: number,
  truncated: boolean,
}
```

**Behavior:**
1. Query `session` table, filter by scope (active/archived/all)
2. Optional project filter
3. Sort and limit
4. Return with basic metadata

**Example:**
```
User: Show me all archived sessions.
AI: /session_list scope="archived" orderBy="updated"
→ 23 archived sessions, most recent first
```

---

## Tool 4: session_archive

**Purpose:** Move session to archive (non-destructive grouping).

**Signature:**
```typescript
session_archive(
  sessionId: string,
  reason?: string                  // e.g., "Completed feature; moving to archive"
): {
  success: boolean,
  sessionId: string,
  archivedAt: string,              // ISO 8601
  message: string,
}
```

**Behavior:**
1. Find session by ID
2. Set `time_archived` in DB (soft-delete, reversible)
3. Log reason in archive metadata
4. Return confirmation

**Example:**
```
User: Archive this completed debugging session.
AI: /session_archive "ses_abc123" reason="Resolved the race condition"
→ Session moved to archive, recoverable anytime
```

---

## Tool 5: session_unarchive

**Purpose:** Restore session from archive.

**Signature:**
```typescript
session_unarchive(
  sessionId: string
): {
  success: boolean,
  sessionId: string,
  unarchivedAt: string,            // ISO 8601
  message: string,
}
```

**Behavior:**
1. Find archived session by ID
2. Clear `time_archived` in DB
3. Return confirmation

---

## Tool 6: session_delete

**Purpose:** Permanently remove session (irreversible).

**Signature:**
```typescript
session_delete(
  sessionId: string,
  force?: boolean                  // Skip confirmation (default: false)
): {
  success: boolean,
  sessionId: string,
  deletedAt: string,
  message: string,
}
```

**Behavior:**
1. Find session by ID
2. If `force: false`, require confirmation (agent must re-call with `force: true`)
3. Delete from `session`, `message`, `part` tables (cascade)
4. Return confirmation

**Example:**
```
User: Delete a failed experiment session.
AI: /session_delete "ses_xyz789"
→ "Session will be permanently deleted. Call with force=true to confirm."
AI: /session_delete "ses_xyz789" force=true
→ Deleted. All messages and parts removed.
```

---

## Tool 7: session_export

**Purpose:** Export transcript to file (Markdown or JSON).

**Signature:**
```typescript
session_export(
  sessionId: string,
  options?: {
    format?: "md" | "json",        // (default: "md")
    outputDir?: string,            // Relative to repo root (default: ".")
  }
): {
  success: boolean,
  sessionId: string,
  format: "md" | "json",
  filepath: string,                // Where the file was written
  size: number,                    // Bytes
  lineCount?: number,              // For markdown only
}
```

**Behavior:**
1. Fetch session + all messages/parts
2. Format as Markdown (frontmatter + conversation body) or JSON (structured)
3. Write to `outputDir/<sessionId>.<ext>`
4. Return filepath and metadata

**Formats:**

**Markdown:**
```markdown
---
sessionId: ses_abc123
created: 2026-09-15T10:30:00Z
updated: 2026-09-15T14:45:00Z
messageCount: 47
tokens: 12500
---

# Session Summary

[Conversation thread...]

## User
[message content]

## Assistant
[message content]

### Tool Call
[tool_name input/output]
```

**JSON:**
```json
{
  "sessionId": "ses_abc123",
  "created": "2026-09-15T10:30:00Z",
  "updated": "2026-09-15T14:45:00Z",
  "messages": [
    {
      "id": "msg_001",
      "role": "user",
      "content": "...",
      "timestamp": "2026-09-15T10:30:00Z"
    },
    {
      "id": "msg_002",
      "role": "assistant",
      "content": "...",
      "parts": [...]
    }
  ]
}
```

---

## Tool 8: session_analyze

**Purpose:** Report on session metrics: tokens, cost, tools used, agent chains.

**Signature:**
```typescript
session_analyze(
  sessionId?: string               // Current session if omitted
): {
  sessionId: string,
  title: string,
  duration: string,                // e.g., "2 hours 15 min"
  metrics: {
    messageCount: number,
    turnCount: number,
    tokens: {
      prompt: number,
      completion: number,
      total: number,
    },
    cost: {
      usd: number,
      breakdown: {
        model: string,
        perMillionTokens: number,
      }
    },
  },
  toolUsage: Array<{
    name: string,
    callCount: number,
    avgDuration_ms: number,
    errorCount: number,
  }>,
  agents: Array<{
    name: string,
    turnCount: number,
    averageTokensPerTurn: number,
  }>,
  subSessions?: Array<{
    id: string,
    title: string,
    tokens: number,
    cost: number,
  }>,  // If this session spawned child sessions
}
```

**Behavior:**
1. Fetch session metrics (may come from opencode-telemetry if installed, or estimated)
2. Aggregate tool usage per tool name
3. Track agent/model per turn
4. Detect parent→child session chains (via `sessionId` reference in messages)
5. Return comprehensive report

**Example:**
```
User: How much has this debugging session cost?
AI: /session_analyze
→ Session: "Debug race condition in payment flow"
   Duration: 3 hours
   Tokens: 45,000 (prompt: 30k, completion: 15k)
   Cost: $0.58
   Tools: 15 calls (file_search, code_edit, bash)
   Models: Claude Haiku (32 turns), Claude Sonnet (8 turns)
```

---

## Tool 9: session_read_transcript

**Purpose:** Fetch full transcript as plain text (for agent context).

**Signature:**
```typescript
session_read_transcript(
  sessionId: string,
  options?: {
    format?: "plain" | "markdown",  // (default: "plain")
    maxTokens?: number,             // Truncate if > this (default: unlimited)
  }
): {
  success: boolean,
  sessionId: string,
  transcript: string,              // Plain text or markdown
  truncated: boolean,
  tokenCount: number,
}
```

**Behavior:**
1. Fetch all messages from session
2. Linearize: User → Assistant → User → ...
3. Optionally truncate to `maxTokens` (from start, not end)
4. Return as plain text or markdown

**Use case:** Agent wants to analyze a past session: `"Use session_read_transcript to review the conversation, then tell me what went wrong."`

---

## Error Handling

All tools return structured errors:

```typescript
{
  success: false,
  error: {
    code: "SESSION_NOT_FOUND" | "INVALID_SESSION_ID" | "ARCHIVE_FULL" | "EXPORT_WRITE_FAILED" | ...,
    message: string,               // Human-readable
    details?: object,              // Additional context
  }
}
```

**Common codes:**
- `SESSION_NOT_FOUND` — session ID doesn't exist
- `INVALID_QUERY` — malformed regex, invalid date format
- `CONFIRMATION_REQUIRED` — force=true needed
- `EXPORT_WRITE_FAILED` — disk write error
- `DB_ERROR` — SQLite error (rare; log + retry advice)

---

## Notes on Implementation

1. **Search performance:** Use SQLite FTS (full-text search) if available; fall back to LIKE for compatibility.
2. **Metrics:** If opencode-telemetry is NOT installed, estimate tokens via message length heuristic (100 tokens ≈ 500 chars).
3. **Archive metadata:** Store in `.opencode/session-archive/` as JSON files (one per archived session) for quick lookup.
4. **Handoff draft generation:** Use template + LLM summarization if agent model available; else use heuristics (top 3 recent messages + files).
5. **Windows path:** Check for `%APPDATA%/ai.opencode.desktop/opencode.db` first; fall back to `~/.local/share/opencode/opencode.db`.

