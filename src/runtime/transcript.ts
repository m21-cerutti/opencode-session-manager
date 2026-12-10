/**
 * Transcript driver (V2): turns `ctx.session.context` messages into plain
 * entries, then renders them as text, Markdown or JSON.
 *
 * Source limit: `ctx.session.context` returns the messages since the latest
 * completed compaction, not the whole history. TODO(SM.gap): the full
 * history (`full: true`) needs upstream Epic U.1 (`message.list` / `export`
 * on the plugin session domain). Every output carries `scope: "context"`.
 */

import type { SessionInfo, SessionMessage } from "./v2";

/** Entry kinds, also the values accepted by the tools' `filter` argument. */
export const ENTRY_KINDS = [
  "user",
  "assistant",
  "tool",
  "system",
  "synthetic",
  "shell",
  "skill",
  "compaction",
] as const;

export type EntryKind = (typeof ENTRY_KINDS)[number];

export interface TranscriptEntry {
  id: string;
  kind: EntryKind;
  /** Epoch ms. */
  time: number;
  text: string;
}

/** Loose view of one message: tests and future hosts may send fields this build does not know. */
type LooseMessage = Record<string, unknown> & { id?: unknown; type?: unknown; time?: unknown };

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function createdAt(message: LooseMessage): number {
  const time = message.time as { created?: unknown } | undefined;
  return typeof time?.created === "number" ? time.created : 0;
}

function toolText(part: Record<string, unknown>): string {
  const name = asString(part.name) || "tool";
  const state = (part.state ?? {}) as Record<string, unknown>;
  const status = asString(state.status) || "unknown";
  let input = "";
  try {
    input = typeof state.input === "string" ? state.input : JSON.stringify(state.input ?? {});
  } catch {
    input = "";
  }
  const content = Array.isArray(state.content) ? (state.content as Array<Record<string, unknown>>) : [];
  const output = content
    .map((item) => (item.type === "text" ? asString(item.text) : `[file ${asString(item.uri)}]`))
    .filter((text) => text.length > 0)
    .join("\n");
  const error = (state.error as { message?: unknown } | undefined)?.message;
  const tail = output || (typeof error === "string" ? `error: ${error}` : "");
  return `${name}(${input}) -> ${status}${tail ? `\n${tail}` : ""}`;
}

/**
 * Flatten V2 session messages into transcript entries, oldest first.
 * Assistant messages split into one `assistant` entry (joined text parts)
 * and one `tool` entry per tool call; reasoning parts are left out.
 * Agent/model/location switches and idle markers carry no conversation text
 * and are skipped.
 */
export function toEntries(messages: readonly SessionMessage[]): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (const raw of messages) {
    const message = raw as unknown as LooseMessage;
    const id = asString(message.id);
    const time = createdAt(message);
    switch (message.type) {
      case "user":
      case "system":
      case "synthetic":
        entries.push({ id, kind: message.type, time, text: asString(message.text) });
        break;
      case "skill":
        entries.push({ id, kind: "skill", time, text: `${asString(message.name)}\n${asString(message.text)}`.trim() });
        break;
      case "shell": {
        const output = (message.output as { output?: unknown } | undefined)?.output;
        entries.push({
          id,
          kind: "shell",
          time,
          text: `$ ${asString(message.command)}${typeof output === "string" && output ? `\n${output}` : ""}`,
        });
        break;
      }
      case "compaction":
        entries.push({ id, kind: "compaction", time, text: asString(message.summary) });
        break;
      case "assistant": {
        const content = Array.isArray(message.content)
          ? (message.content as Array<Record<string, unknown>>)
          : [];
        const text = content
          .filter((part) => part.type === "text")
          .map((part) => asString(part.text))
          .filter((part) => part.length > 0)
          .join("\n\n");
        if (text) {
          entries.push({ id, kind: "assistant", time, text });
        }
        for (const part of content) {
          if (part.type === "tool") {
            entries.push({ id: `${id}:${asString(part.id)}`, kind: "tool", time, text: toolText(part) });
          }
        }
        break;
      }
      default:
        break;
    }
  }
  return entries;
}

/**
 * `true` when the context window starts at a compaction (older history is not
 * visible). Relies on `ctx.session.context` including the compaction message
 * (UNVERIFIED, ADR 0007 note 5).
 */
export function hasCompaction(messages: readonly SessionMessage[]): boolean {
  return messages.some((message) => (message as unknown as LooseMessage).type === "compaction");
}

/**
 * Validate a `filter` argument. Returns the kinds, `undefined` for "all", or
 * an error message naming the valid kinds.
 */
export function parseFilter(filter: unknown): { ok: true; kinds?: EntryKind[] } | { ok: false; error: string } {
  if (filter === undefined || filter === null) {
    return { ok: true };
  }
  if (!Array.isArray(filter) || filter.some((kind) => !ENTRY_KINDS.includes(kind as EntryKind))) {
    return { ok: false, error: `Invalid filter: expected an array of ${ENTRY_KINDS.join(", ")}` };
  }
  return { ok: true, kinds: filter as EntryKind[] };
}

export function filterEntries(entries: TranscriptEntry[], kinds?: EntryKind[]): TranscriptEntry[] {
  return kinds ? entries.filter((entry) => kinds.includes(entry.kind)) : entries;
}

export function renderText(entries: TranscriptEntry[]): string {
  return entries.map((entry) => `[${entry.kind.toUpperCase()}]\n${entry.text}`).join("\n\n---\n\n");
}

function iso(ms: number | undefined): string | undefined {
  return typeof ms === "number" && ms > 0 ? new Date(ms).toISOString() : undefined;
}

/** Session header fields shared by both export formats. */
export function sessionSummary(session: SessionInfo): Record<string, unknown> {
  return {
    id: session.id,
    title: session.title ?? null,
    projectID: session.projectID,
    directory: session.location?.directory,
    agent: session.agent ?? null,
    model: session.model ? `${session.model.providerID}/${session.model.id}` : null,
    created: iso(session.time?.created),
    updated: iso(session.time?.updated),
    archived: typeof session.time?.archived === "number",
    cost: session.cost,
    tokens: session.tokens,
  };
}

export function exportMarkdown(
  session: SessionInfo,
  entries: TranscriptEntry[],
  includeMetadata: boolean
): string {
  let markdown = "";
  if (includeMetadata) {
    const summary = sessionSummary(session);
    markdown += `# ${session.title ?? session.id}\n\n`;
    markdown += `**Session ID:** \`${session.id}\`\n\n`;
    markdown += `**Created:** ${summary.created ?? "unknown"}\n\n`;
    markdown += `**Updated:** ${summary.updated ?? "unknown"}\n\n`;
    markdown += `**Scope:** context window (messages since the latest compaction)\n\n`;
    markdown += `---\n\n`;
  }
  for (const entry of entries) {
    const label = entry.kind.charAt(0).toUpperCase() + entry.kind.slice(1);
    markdown += `**${label}**\n\n${entry.text}\n\n`;
  }
  return markdown;
}

export function exportJson(
  session: SessionInfo,
  entries: TranscriptEntry[],
  includeMetadata: boolean
): string {
  const data: Record<string, unknown> = { scope: "context" };
  if (includeMetadata) {
    data.metadata = sessionSummary(session);
  }
  data.messages = entries.map((entry) => ({
    kind: entry.kind,
    text: entry.text,
    created: iso(entry.time),
  }));
  return JSON.stringify(data, null, 2);
}
