/**
 * Shared types for session management
 */

export interface Session {
  id: string;
  title: string;
  created: string; // ISO 8601
  updated: string; // ISO 8601
  archived: boolean;
  projectId?: string;
  parentId?: string; // session.parent_id, set for child/sub-agent sessions
  messageCount: number;
  tokens?: number; // tokens_input + tokens_output + tokens_reasoning
  cost?: number; // USD, recorded by OpenCode on session.cost
  timeArchived?: string; // ISO 8601, undefined if not archived
}

export interface SessionMessage {
  id: string;
  sessionId: string;
  role: "user" | "assistant";
  content: string;
  created: string; // ISO 8601
}

export interface SessionMetrics {
  sessionId: string;
  totalMessages: number;
  /** inputTokens + outputTokens + reasoningTokens (cache counters excluded). */
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** USD, read from session.cost. Recorded by OpenCode, never estimated. */
  cost: number;
  /** Count of `part` rows with data.type = "tool". */
  toolCalls: number;
  /** Distinct tool names from part.data.tool. */
  toolsUsed: string[];
  /** Raw `part` row counts per data.type (text, tool, reasoning, patch, ...). */
  partCounts: Record<string, number>;
  duration: number; // milliseconds
}

export interface ExportFormat {
  format: "markdown" | "json";
  content: string;
}

export interface ArchiveRecord {
  sessionId: string;
  archivedAt: string; // ISO 8601
  reason?: string;
  restoredAt?: string; // ISO 8601
}

export interface SearchOptions {
  regex?: boolean;
  fuzzy?: boolean;
  scope?: "all" | "current";
  filter?: {
    after?: string; // ISO 8601 or relative like "7 days ago"
    before?: string;
    role?: "user" | "assistant";
  };
}

export interface ProjectSummary {
  id: string;
  path: string; // project.worktree
  lastActivity: number | null; // UNIX epoch ms, MAX(session.time_updated); null if no sessions
}

export interface SearchResult {
  id: string;
  title: string;
  created: string;
  updated: string;
  archived: boolean;
  projectId?: string;
  messageCount: number;
  matchCount: number;
}
