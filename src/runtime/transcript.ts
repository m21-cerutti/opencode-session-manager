/**
 * Transcript driver: export and format session conversations
 */

import { getSessionMessages, getSession } from "./db";
import type { Session, ExportFormat } from "./types";

interface TranscriptOptions {
  includeMetadata?: boolean;
  includeCost?: boolean;
  indent?: number;
}

/**
 * Export session as Markdown
 */
export function exportAsMarkdown(
  sessionId: string,
  options?: TranscriptOptions
): ExportFormat {
  const session = getSession(sessionId);
  if (!session) {
    throw new Error(`Session not found: ${sessionId}`);
  }

  const messages = getSessionMessages(sessionId);
  const { includeMetadata = true, includeCost = false } = options || {};

  let markdown = "";

  if (includeMetadata) {
    markdown += `# ${session.title}\n\n`;
    markdown += `**Session ID:** \`${session.id}\`\n\n`;
    markdown += `**Created:** ${session.created}\n\n`;
    markdown += `**Updated:** ${session.updated}\n\n`;
    markdown += `**Messages:** ${session.messageCount}\n\n`;
    if (session.tokens) {
      markdown += `**Tokens:** ${session.tokens}\n\n`;
    }
    if (includeCost && session.cost) {
      markdown += `**Est. Cost:** $${session.cost.toFixed(4)}\n\n`;
    }
    markdown += `---\n\n`;
  }

  for (const msg of messages) {
    const roleLabel = msg.role === "user" ? "**User**" : "**Assistant**";
    markdown += `${roleLabel}\n\n${msg.content}\n\n`;
  }

  return {
    format: "markdown",
    content: markdown,
  };
}

/**
 * Export session as JSON
 */
export function exportAsJSON(
  sessionId: string,
  options?: TranscriptOptions
): ExportFormat {
  const session = getSession(sessionId);
  if (!session) {
    throw new Error(`Session not found: ${sessionId}`);
  }

  const messages = getSessionMessages(sessionId);
  const { includeMetadata = true, includeCost = false, indent = 2 } = options || {};

  const exportData: Record<string, unknown> = {};

  if (includeMetadata) {
    exportData.metadata = {
      id: session.id,
      title: session.title,
      created: session.created,
      updated: session.updated,
      archived: session.archived,
      messageCount: session.messageCount,
      tokens: session.tokens,
      ...(includeCost && { cost: session.cost }),
    };
  }

  exportData.messages = messages.map((msg) => ({
    role: msg.role,
    content: msg.content,
    created: msg.created,
  }));

  return {
    format: "json",
    content: JSON.stringify(exportData, null, indent),
  };
}

/**
 * Generate a summary for handoff (list key points from conversation)
 */
export function generateHandoffSummary(sessionId: string, limit: number = 5): string {
  const session = getSession(sessionId);
  if (!session) {
    throw new Error(`Session not found: ${sessionId}`);
  }

  const messages = getSessionMessages(sessionId);

  // Extract key assistant messages (decisions, accomplishments)
  const assistantMessages = messages
    .filter((m) => m.role === "assistant")
    .slice(-limit);

  let summary = `## Summary of session ${sessionId}\n\n`;
  summary += `**Title:** ${session.title}\n\n`;
  summary += `**Key Points:**\n\n`;

  for (const msg of assistantMessages) {
    // Take first sentence/paragraph from assistant message
    const lines = msg.content.split("\n").filter((l) => l.trim());
    if (lines.length > 0) {
      const keyPoint = lines[0].substring(0, 100);
      summary += `- ${keyPoint}\n`;
    }
  }

  return summary;
}

/**
 * Format session for display (abbreviated)
 */
export function formatSessionBrief(session: Session): string {
  const archivedLabel = session.archived ? " [ARCHIVED]" : "";
  return `${session.title}${archivedLabel} (${session.messageCount} msgs, ${session.created})`;
}
