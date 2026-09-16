/**
 * Fixture database + tool harness for the tool test suites (N8).
 *
 * Builds a throwaway SQLite file that mirrors the OpenCode schema verified in
 * TODO.md Phase 2 ("Ground truth"), injects it into the runtime via
 * `__setDb`, and boots the real plugin to obtain its 9 tools.
 *
 * The live `opencode.db` is NEVER opened by these tests.
 */

import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import plugin from "../../src/plugin/index";
import { __setArchiveIndexPath } from "../../src/runtime/archive";
import { __setDb } from "../../src/runtime/db";
import { resetLogger } from "../../src/runtime/logger";
import type { SqlDatabase } from "../../src/runtime/sqlite";

/**
 * Subset of OpenCode's schema the plugin reads (see `REQUIRED_COLUMNS`).
 * Columns the plugin never touches are omitted on purpose.
 */
export const FIXTURE_SCHEMA = `
CREATE TABLE session (
  id            TEXT PRIMARY KEY,
  parent_id     TEXT,
  project_id    TEXT,
  workspace_id  TEXT,
  title         TEXT,
  time_created  INTEGER NOT NULL,
  time_updated  INTEGER NOT NULL,
  time_archived INTEGER,
  cost          REAL,
  tokens_input        INTEGER,
  tokens_output       INTEGER,
  tokens_reasoning    INTEGER,
  tokens_cache_read   INTEGER,
  tokens_cache_write  INTEGER
);

CREATE TABLE message (
  id           TEXT PRIMARY KEY,
  session_id   TEXT NOT NULL,
  time_created INTEGER NOT NULL,
  time_updated INTEGER NOT NULL,
  data         TEXT NOT NULL
);

CREATE TABLE part (
  id           TEXT PRIMARY KEY,
  message_id   TEXT NOT NULL,
  session_id   TEXT NOT NULL,
  time_created INTEGER NOT NULL,
  data         TEXT NOT NULL
);
`;

/** Epoch MILLISECONDS, like the real schema. */
const T0 = 1_700_000_000_000;

export const SESSIONS = {
  /** Active, two messages, tool + reasoning parts, non-zero cost. */
  alpha: "ses_alpha",
  /** Active, one message, most recently updated. */
  beta: "ses_beta",
  /** Archived by OpenCode itself (`time_archived` set), no messages. */
  gamma: "ses_gamma",
  /** Active child of alpha. */
  child: "ses_child",
} as const;

export const TITLES = {
  alpha: "Nightly execution plan",
  beta: "Worktree handoff draft",
  gamma: "Old archived research",
  child: "Child of alpha",
} as const;

export const ALPHA_TOKENS = {
  cost: 1.2345,
  input: 100,
  output: 200,
  reasoning: 50,
  cacheRead: 10,
  cacheWrite: 5,
} as const;

/** Fixed id returned by the mocked `client.session.create` (session_handoff). */
export const CREATED_SESSION_ID = "ses_handoff_created";

/**
 * What the mocked `client.session.delete` resolves to. Mirrors the hey-api
 * "fields" shape the real SDK returns: exactly one of `data` / `error` is set.
 */
export interface SessionDeleteResult {
  data?: boolean;
  error?: unknown;
}

export interface Fixture {
  /** Temp directory acting as the project root (holds `.opencode/`). */
  directory: string;
  /** Path of the fixture database file. */
  dbPath: string;
  /** The injected handle, so error-path tests can restore it. */
  db: SqlDatabase;
  /** The 9 plugin tools, keyed by tool name. */
  tools: Record<string, FixtureTool>;
  /** Every `client.app.log` body the plugin emitted. */
  logs: Array<Record<string, unknown>>;
  /** Session ids passed to the mocked `client.session.delete`, in call order. */
  deleted: string[];
  /** Swap what the mocked `client.session.delete` returns. Defaults to `{ data: true }`. */
  setDeleteResult(result: SessionDeleteResult): void;
  /** Make the mocked `client.session.delete` reject instead of resolve (network failure). */
  setDeleteRejection(error: unknown | null): void;
  cleanup(): void;
}

export interface FixtureTool {
  description: string;
  args: Record<string, unknown>;
  execute(args: unknown, context: unknown): Promise<string>;
}

function seed(db: Database.Database): void {
  db.exec(FIXTURE_SCHEMA);

  const insertSession = db.prepare(
    `INSERT INTO session (id, parent_id, project_id, workspace_id, title,
                          time_created, time_updated, time_archived, cost,
                          tokens_input, tokens_output, tokens_reasoning,
                          tokens_cache_read, tokens_cache_write)
     VALUES (@id, @parent_id, @project_id, @workspace_id, @title,
             @time_created, @time_updated, @time_archived, @cost,
             @tokens_input, @tokens_output, @tokens_reasoning,
             @tokens_cache_read, @tokens_cache_write)`
  );

  insertSession.run({
    id: SESSIONS.alpha,
    parent_id: null,
    project_id: "prj_main",
    workspace_id: "wrk_main",
    title: TITLES.alpha,
    time_created: T0,
    time_updated: T0 + 500_000,
    time_archived: null,
    cost: ALPHA_TOKENS.cost,
    tokens_input: ALPHA_TOKENS.input,
    tokens_output: ALPHA_TOKENS.output,
    tokens_reasoning: ALPHA_TOKENS.reasoning,
    tokens_cache_read: ALPHA_TOKENS.cacheRead,
    tokens_cache_write: ALPHA_TOKENS.cacheWrite,
  });

  insertSession.run({
    id: SESSIONS.beta,
    parent_id: null,
    project_id: "prj_main",
    workspace_id: "wrk_main",
    title: TITLES.beta,
    time_created: T0 + 100_000,
    time_updated: T0 + 900_000,
    time_archived: null,
    cost: 0.5,
    tokens_input: 10,
    tokens_output: 20,
    tokens_reasoning: 0,
    tokens_cache_read: 0,
    tokens_cache_write: 0,
  });

  // Nulls everywhere optional, to exercise the `?? 0` / "(untitled)" paths.
  insertSession.run({
    id: SESSIONS.gamma,
    parent_id: null,
    project_id: "prj_other",
    workspace_id: null,
    title: TITLES.gamma,
    time_created: T0 - 1_000_000_000,
    time_updated: T0 + 100_000,
    time_archived: T0 + 200_000,
    cost: null,
    tokens_input: null,
    tokens_output: null,
    tokens_reasoning: null,
    tokens_cache_read: null,
    tokens_cache_write: null,
  });

  insertSession.run({
    id: SESSIONS.child,
    parent_id: SESSIONS.alpha,
    project_id: "prj_main",
    workspace_id: "wrk_main",
    title: TITLES.child,
    time_created: T0 + 200_000,
    time_updated: T0 + 300_000,
    time_archived: null,
    cost: 0,
    tokens_input: 0,
    tokens_output: 0,
    tokens_reasoning: 0,
    tokens_cache_read: 0,
    tokens_cache_write: 0,
  });

  const insertMessage = db.prepare(
    `INSERT INTO message (id, session_id, time_created, time_updated, data)
     VALUES (?, ?, ?, ?, ?)`
  );
  const insertPart = db.prepare(
    `INSERT INTO part (id, message_id, session_id, time_created, data)
     VALUES (?, ?, ?, ?, ?)`
  );

  // --- alpha: user question, assistant answer split over two text parts ---
  insertMessage.run(
    "msg_alpha_1",
    SESSIONS.alpha,
    T0 + 1_000,
    T0 + 1_000,
    JSON.stringify({ role: "user" })
  );
  insertPart.run(
    "prt_alpha_1",
    "msg_alpha_1",
    SESSIONS.alpha,
    T0 + 1_000,
    JSON.stringify({ type: "text", text: "Please implement the sqlite driver" })
  );

  insertMessage.run(
    "msg_alpha_2",
    SESSIONS.alpha,
    T0 + 61_000,
    T0 + 61_000,
    JSON.stringify({ role: "assistant" })
  );
  insertPart.run(
    "prt_alpha_2",
    "msg_alpha_2",
    SESSIONS.alpha,
    T0 + 61_000,
    JSON.stringify({ type: "text", text: "Done: driver added" })
  );
  insertPart.run(
    "prt_alpha_3",
    "msg_alpha_2",
    SESSIONS.alpha,
    T0 + 61_100,
    JSON.stringify({ type: "text", text: "with a node:sqlite fallback" })
  );
  insertPart.run(
    "prt_alpha_4",
    "msg_alpha_2",
    SESSIONS.alpha,
    T0 + 61_200,
    JSON.stringify({ type: "tool", tool: "edit" })
  );
  insertPart.run(
    "prt_alpha_5",
    "msg_alpha_2",
    SESSIONS.alpha,
    T0 + 61_300,
    JSON.stringify({ type: "tool", tool: "bash" })
  );
  insertPart.run(
    "prt_alpha_6",
    "msg_alpha_2",
    SESSIONS.alpha,
    T0 + 61_400,
    JSON.stringify({ type: "reasoning" })
  );

  // --- beta: single user message, no tools ---
  insertMessage.run(
    "msg_beta_1",
    SESSIONS.beta,
    T0 + 120_000,
    T0 + 120_000,
    JSON.stringify({ role: "user" })
  );
  insertPart.run(
    "prt_beta_1",
    "msg_beta_1",
    SESSIONS.beta,
    T0 + 120_000,
    JSON.stringify({ type: "text", text: "Notes about worktree isolation" })
  );

  // gamma has no messages on purpose (empty-session path).
}

/**
 * Wrap a better-sqlite3 handle in the runtime's `SqlDatabase` shape.
 */
function asSqlDatabase(handle: Database.Database, path: string): SqlDatabase {
  return {
    driver: "better-sqlite3",
    path,
    prepare(sql: string) {
      const statement = handle.prepare(sql);
      return {
        get: (...params: unknown[]) => statement.get(...params),
        all: (...params: unknown[]) => statement.all(...params) as unknown[],
      };
    },
    close() {
      handle.close();
    },
  };
}

/**
 * Build the fixture DB, inject it, and boot the plugin.
 * Call `cleanup()` in `afterAll`.
 */
export async function createFixture(): Promise<Fixture> {
  const directory = mkdtempSync(join(tmpdir(), "session-manager-tools-"));
  const dbPath = join(directory, "fixture.db");

  const handle = new Database(dbPath);
  seed(handle);

  const db = asSqlDatabase(handle, dbPath);
  __setDb(db);

  const logs: Array<Record<string, unknown>> = [];
  const deleted: string[] = [];
  const deleteState: { result: SessionDeleteResult; rejection: unknown | null } = {
    result: { data: true },
    rejection: null,
  };

  const client = {
    app: {
      log: async (options: { body: Record<string, unknown> }) => {
        logs.push(options.body);
        return { data: true };
      },
    },
    // The real deletion happens server-side; the fixture DB is never mutated.
    session: {
      delete: async (options: { path: { id: string } }) => {
        deleted.push(options.path.id);
        if (deleteState.rejection !== null) {
          throw deleteState.rejection;
        }
        return deleteState.result;
      },
      // The real creation happens server-side too; always succeeds with a
      // fixed fake session, same shape as the real SDK's `Session` (id,
      // projectID, directory, title).
      create: async (options: {
        body?: { parentID?: string; title?: string };
        query?: { directory?: string };
      }) => {
        return {
          data: {
            id: CREATED_SESSION_ID,
            projectID: "prj_main",
            directory: options.query?.directory ?? directory,
            title: options.body?.title ?? "",
          },
        };
      },
    },
  };

  const hooks = await plugin({ client, directory } as never);
  const tools = hooks.tool as unknown as Record<string, FixtureTool>;

  return {
    directory,
    dbPath,
    db,
    tools,
    logs,
    deleted,
    setDeleteResult(result: SessionDeleteResult) {
      deleteState.result = result;
    },
    setDeleteRejection(error: unknown | null) {
      deleteState.rejection = error;
    },
    cleanup() {
      __setDb(null);
      __setArchiveIndexPath(null);
      resetLogger();
      handle.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

/**
 * A `SqlDatabase` whose every query throws — exercises the tools' error paths
 * without needing a broken file on disk.
 */
export function createFailingDb(message = "disk I/O error"): SqlDatabase {
  return {
    driver: "better-sqlite3",
    path: "(failing)",
    prepare() {
      throw new Error(message);
    },
    close() {
      /* nothing to close */
    },
  };
}

/** Minimal tool context; none of the 9 tools read it. */
export function toolContext(): unknown {
  return {
    sessionID: "ses_test",
    messageID: "msg_test",
    agent: "build",
    abort: new AbortController().signal,
  };
}
