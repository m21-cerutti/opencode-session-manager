/**
 * Metrics driver: analyze session usage (tokens, cost, tool calls, skills)
 */

import { getSession, getSessionMessages, initDb } from "./db";
import type { SessionMetrics } from "./types";

/**
 * Analyze a session and return metrics
 */
export function analyzeSession(sessionId: string): SessionMetrics {
  const session = getSession(sessionId);
  if (!session) {
    throw new Error(`Session not found: ${sessionId}`);
  }

  const messages = getSessionMessages(sessionId);
  const db = initDb();

  try {
    // Get detailed token counts
    const sessionStmt = db.prepare(
      `SELECT prompt_tokens, completion_tokens FROM session WHERE id = ?`
    );
    const tokenData = sessionStmt.get(sessionId) as {
      prompt_tokens: number;
      completion_tokens: number;
    } | undefined;

    const promptTokens = tokenData?.prompt_tokens || 0;
    const completionTokens = tokenData?.completion_tokens || 0;
    const totalTokens = promptTokens + completionTokens;

    // Estimate cost (rough: $0.003 per 1K prompt tokens, $0.006 per 1K completion tokens)
    const estimatedCost = (promptTokens * 0.000003) + (completionTokens * 0.000006);

    // Count tool calls from messages
    let toolCalls = 0;
    const skillsUsed = new Set<string>();

    for (const msg of messages) {
      // Parse content for tool calls and skill mentions
      if (msg.role === "assistant") {
        // Simple heuristic: count function-call-like patterns
        const toolMatches = (msg.content.match(/\w+\(/g) || []).length;
        toolCalls += toolMatches;

        // Extract skill mentions (e.g., @skill-name or /skill-command)
        const skillMatches = msg.content.match(/@[\w-]+/g) || [];
        skillMatches.forEach((match) => skillsUsed.add(match));
      }
    }

    // Calculate duration
    let duration = 0;
    if (messages.length >= 2) {
      const first = new Date(messages[0].created);
      const last = new Date(messages[messages.length - 1].created);
      duration = last.getTime() - first.getTime();
    }

    return {
      sessionId,
      totalMessages: session.messageCount,
      totalTokens,
      promptTokens,
      completionTokens,
      estimatedCost,
      toolCalls,
      skillsUsed: Array.from(skillsUsed),
      duration,
    };
  } catch (error) {
    throw new Error(
      `Failed to analyze session: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/**
 * Get cost breakdown across multiple sessions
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
      sessionCosts[sessionId] = metrics.estimatedCost;
      totalCost += metrics.estimatedCost;
    } catch {
      // Skip sessions that fail to analyze
    }
  }

  return {
    totalCost,
    sessionCosts,
    averageCost: sessionIds.length > 0 ? totalCost / sessionIds.length : 0,
  };
}

/**
 * Format metrics for display
 */
export function formatMetrics(metrics: SessionMetrics): string {
  return `
Session Metrics for ${metrics.sessionId}:
- Total Messages: ${metrics.totalMessages}
- Total Tokens: ${metrics.totalTokens.toLocaleString()}
  - Prompt: ${metrics.promptTokens.toLocaleString()}
  - Completion: ${metrics.completionTokens.toLocaleString()}
- Estimated Cost: $${metrics.estimatedCost.toFixed(4)}
- Tool Calls: ${metrics.toolCalls}
- Skills Used: ${metrics.skillsUsed.length > 0 ? metrics.skillsUsed.join(", ") : "None"}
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
