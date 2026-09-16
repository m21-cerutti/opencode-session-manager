/**
 * Metrics driver: analyze session usage (tokens, cost, tool calls).
 *
 * Cost and token counts are read straight off the `session` row (D5).
 * OpenCode already records them per session; recomputing from message
 * contents would be both wrong and model-dependent.
 *
 * Tool usage comes from `part` rows (`data.type = "tool"`), not from
 * pattern-matching message text.
 */

import {
  countPartTypes,
  getSession,
  getSessionMessages,
  getSessionTokens,
  getToolNames,
} from "./db";
import type { SessionMetrics } from "./types";

/**
 * Analyze a session and return metrics.
 */
export function analyzeSession(sessionId: string): SessionMetrics {
  const session = getSession(sessionId);
  if (!session) {
    throw new Error(`Session not found: ${sessionId}`);
  }

  try {
    const tokens = getSessionTokens(sessionId) ?? {
      cost: 0,
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
    };

    const partCounts = countPartTypes(sessionId);
    const toolsUsed = getToolNames(sessionId);

    // Session duration: first to last message timestamp.
    const messages = getSessionMessages(sessionId);
    let duration = 0;
    if (messages.length >= 2) {
      const first = new Date(messages[0].created).getTime();
      const last = new Date(messages[messages.length - 1].created).getTime();
      duration = last - first;
    }

    return {
      sessionId,
      totalMessages: session.messageCount,
      totalTokens: tokens.input + tokens.output + tokens.reasoning,
      inputTokens: tokens.input,
      outputTokens: tokens.output,
      reasoningTokens: tokens.reasoning,
      cacheReadTokens: tokens.cacheRead,
      cacheWriteTokens: tokens.cacheWrite,
      cost: tokens.cost,
      toolCalls: partCounts.tool ?? 0,
      toolsUsed,
      partCounts,
      duration,
    };
  } catch (error) {
    throw new Error(
      `Failed to analyze session: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/**
 * Cost breakdown across multiple sessions.
 */
export function getProjectCost(sessionIds: string[]): {
  totalCost: number;
  sessionCosts: Record<string, number>;
  averageCost: number;
} {
  const sessionCosts: Record<string, number> = {};
  let totalCost = 0;

  for (const sessionId of sessionIds) {
    try {
      const metrics = analyzeSession(sessionId);
      sessionCosts[sessionId] = metrics.cost;
      totalCost += metrics.cost;
    } catch {
      // Skip sessions that fail to analyze.
    }
  }

  return {
    totalCost,
    sessionCosts,
    averageCost: sessionIds.length > 0 ? totalCost / sessionIds.length : 0,
  };
}

/**
 * Format metrics for display.
 */
export function formatMetrics(metrics: SessionMetrics): string {
  const parts = Object.entries(metrics.partCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([type, count]) => `${type}=${count}`)
    .join(", ");

  return `
Session Metrics for ${metrics.sessionId}:
- Total Messages: ${metrics.totalMessages}
- Total Tokens: ${metrics.totalTokens.toLocaleString()}
  - Input: ${metrics.inputTokens.toLocaleString()}
  - Output: ${metrics.outputTokens.toLocaleString()}
  - Reasoning: ${metrics.reasoningTokens.toLocaleString()}
  - Cache read/write: ${metrics.cacheReadTokens.toLocaleString()}/${metrics.cacheWriteTokens.toLocaleString()}
- Cost: $${metrics.cost.toFixed(4)}
- Tool Calls: ${metrics.toolCalls}
- Tools Used: ${metrics.toolsUsed.length > 0 ? metrics.toolsUsed.join(", ") : "None"}
- Parts: ${parts || "None"}
- Duration: ${formatDuration(metrics.duration)}
  `.trim();
}

function formatDuration(milliseconds: number): string {
  if (milliseconds === 0) {
    return "Unknown";
  }

  const seconds = Math.floor(milliseconds / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);

  if (hours > 0) {
    return `${hours}h ${minutes % 60}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds % 60}s`;
  }
  return `${seconds}s`;
}
