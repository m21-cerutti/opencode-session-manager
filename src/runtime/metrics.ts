/**
 * Metrics driver (V2): session totals come from the session record
 * (`Session.Info.cost` / `tokens` / `outcome` / `time`), recorded by OpenCode
 * and never recomputed (D5). Message and tool counts come from
 * `ctx.session.context`, so they only cover the context window (messages
 * since the latest compaction); the output says so with `countsScope`.
 */

import type { SessionInfo, SessionMessage } from "./v2";

export interface SessionMetrics {
  sessionId: string;
  outcome: string | null;
  cost: number;
  tokens: {
    total: number;
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
    cacheWrite: number;
  };
  durationMs: number;
  countsScope: "context";
  messageCounts: Record<string, number>;
  toolCalls: number;
  toolsUsed: string[];
}

export function analyzeSession(session: SessionInfo, messages: readonly SessionMessage[]): SessionMetrics {
  const tokens = session.tokens ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
  const messageCounts: Record<string, number> = {};
  const tools = new Set<string>();
  let toolCalls = 0;

  for (const raw of messages) {
    const message = raw as unknown as { type?: unknown; content?: unknown };
    const type = typeof message.type === "string" ? message.type : "unknown";
    messageCounts[type] = (messageCounts[type] ?? 0) + 1;
    if (type === "assistant" && Array.isArray(message.content)) {
      for (const part of message.content as Array<{ type?: unknown; name?: unknown }>) {
        if (part.type === "tool") {
          toolCalls += 1;
          if (typeof part.name === "string") {
            tools.add(part.name);
          }
        }
      }
    }
  }

  const created = session.time?.created ?? 0;
  const updated = session.time?.updated ?? 0;

  return {
    sessionId: session.id,
    outcome: session.outcome ?? null,
    cost: typeof session.cost === "number" ? session.cost : 0,
    tokens: {
      total: tokens.input + tokens.output + tokens.reasoning,
      input: tokens.input,
      output: tokens.output,
      reasoning: tokens.reasoning,
      cacheRead: tokens.cache?.read ?? 0,
      cacheWrite: tokens.cache?.write ?? 0,
    },
    durationMs: created > 0 && updated >= created ? updated - created : 0,
    countsScope: "context",
    messageCounts,
    toolCalls,
    toolsUsed: [...tools].sort(),
  };
}

export function formatMetrics(metrics: SessionMetrics): string {
  const counts = Object.entries(metrics.messageCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([type, count]) => `${type}=${count}`)
    .join(", ");

  return `
Session Metrics for ${metrics.sessionId}:
- Outcome: ${metrics.outcome ?? "unknown"}
- Total Tokens: ${metrics.tokens.total.toLocaleString()}
  - Input: ${metrics.tokens.input.toLocaleString()}
  - Output: ${metrics.tokens.output.toLocaleString()}
  - Reasoning: ${metrics.tokens.reasoning.toLocaleString()}
  - Cache read/write: ${metrics.tokens.cacheRead.toLocaleString()}/${metrics.tokens.cacheWrite.toLocaleString()}
- Cost: $${metrics.cost.toFixed(4)}
- Duration: ${formatDuration(metrics.durationMs)}
- Context window: messages ${counts || "none"}; tool calls ${metrics.toolCalls}; tools ${
    metrics.toolsUsed.length > 0 ? metrics.toolsUsed.join(", ") : "none"
  }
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
