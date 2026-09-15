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
  messageCount: number;
  tokens?: number;
  cost?: number;
  timeArchived?: string; // ISO 8601, null if not archived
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
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  estimatedCost: number; // USD
  toolCalls: number;
  skillsUsed: string[];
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
