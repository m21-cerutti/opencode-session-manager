/**
 * opencode-session-manager plugin
 *
 * Minimal hello-world version: single session_list tool
 *
 * TODO: Add remaining 8 tools:
 * - session_handoff
 * - session_search
 * - session_archive
 * - session_unarchive
 * - session_delete
 * - session_export
 * - session_analyze
 * - session_read_transcript
 */

import type { Plugin } from "@opencode-ai/plugin";
import { tool } from "@opencode-ai/plugin";

/**
 * List all OpenCode sessions with optional filters
 */
const session_list = tool({
  description:
    "List all OpenCode sessions with optional filters (archived, date range, role)",
  args: {
    archived: tool.schema
      .boolean()
      .optional()
      .describe(
        "If true, show only archived sessions; if false, only active; if omitted, show all"
      ),
    limit: tool.schema
      .number()
      .int()
      .positive()
      .optional()
      .default(20)
      .describe("Maximum number of sessions to return (default 20)"),
    offset: tool.schema
      .number()
      .int()
      .nonnegative()
      .optional()
      .default(0)
      .describe("Number of sessions to skip (for pagination)"),
    sortBy: tool.schema
      .enum(["created", "updated", "title"])
      .optional()
      .default("updated")
      .describe("Sort field (default: updated)"),
    order: tool.schema
      .enum(["asc", "desc"])
      .optional()
      .default("desc")
      .describe("Sort order (default: descending)"),
  },

  async execute(args, context) {
    // TODO: Implement session listing
    // 1. Detect OpenCode DB location (Windows vs POSIX)
    // 2. Query session table with filters
    // 3. Return list of sessions with metadata (id, title, tokens, cost, created, updated, archived)

    return JSON.stringify(
      {
        sessions: [],
        total: 0,
        args,
        message:
          "TODO: session_list not yet implemented. Placeholder returns empty list.",
      },
      null,
      2
    );
  },
});

// Export the plugin with the single tool
const plugin: Plugin = async (input) => {
  return {
    tool: {
      session_list,
    },
  };
};

export default plugin;
