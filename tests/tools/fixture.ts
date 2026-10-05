/**
 * Fixture database + tool harness for the tool test suites (N8).
 *
 * Builds a throwaway SQLite file that mirrors the OpenCode schema verified in
 * TODO.md Phase 2 ("Ground truth"), injects it into the runtime via
 * `__setDb`, and boots the real plugin to obtain its tools.
 *
 * The live `opencode.db` is NEVER opened by these tests, and neither is the
 * developer's real `~/.config/opencode/session-manager.jsonc`: `createFixture`
 * redirects HOME/USERPROFILE at a throwaway directory for the lifetime of the
 * fixture, so the cross-project defaults under test are the schema defaults.
 */

import type { ToolContext } from "@opencode-ai/plugin";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import plugin from "../../src/plugin/index";
import { __setArchiveIndexPath } from "../../src/runtime/archive";
import { __setDb } from "../../src/runtime/db";
import { resetLogger } from "../../src/runtime/logger";
import { resetSettingsCache } from "../../src/runtime/settings";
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

CREATE TABLE project (
  id           TEXT PRIMARY KEY,
  worktree     TEXT NOT NULL,
  time_created INTEGER NOT NULL,
  time_updated INTEGER NOT NULL,
  sandboxes    TEXT NOT NULL DEFAULT '[]'
);
`;

/** Epoch MILLISECONDS, like the real schema. */
const T0 = 1_700_000_000_000;

/** Project ids seeded into the fixture `project` table. */
export const PROJECTS = {
  /** Owns alpha, beta and child. Its `worktree` is the fixture directory when
   *  `createFixture({ registerProject: true })`. */
  main: "prj_main",
  /** Owns gamma only — the "other project" in every cross-project test. */
  other: "prj_other",
  /** Has no sessions at all, so its `lastActivity` is null. */
  empty: "prj_empty",
} as const;

/**
 * Root of the `worktree` values for the projects that are never the current
 * one. A throwaway temp path, unique per module load: since `session_export`
 * writes real files under a target project's worktree, these paths must be
 * writable AND disposable — never a fixed location on the real filesystem.
 *
 * The directory is deliberately NOT created at import time. Importing this
 * module (some suites only want `FIXTURE_SCHEMA` / `asSqlDatabase`) must have no
 * filesystem side effect; `createFixture()` creates each project path (a
 * `session_handoff` into a missing worktree is refused), and `cleanup()` removes
 * the whole root.
 */
const PROJECT_ROOT = join(
  tmpdir(),
  `session-manager-projects-${process.pid}-${randomUUID().slice(0, 8)}`
);

/**
 * `worktree` values for the projects that are never the current one.
 * Absolute and platform-normalized so the comparison in
 * `getProjectIdForDirectory` is deterministic on Windows and POSIX alike.
 */
export const PROJECT_PATHS = {
  other: resolve(join(PROJECT_ROOT, "other-project")),
  empty: resolve(join(PROJECT_ROOT, "empty-project")),
  /** Used as `prj_main.worktree` when the fixture directory is NOT registered. */
  unregisteredMain: resolve(join(PROJECT_ROOT, "main-project")),
} as const;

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
 * Session id `toolContext()` reports as the CALLING session, i.e. the id
 * `session_handoff` passes to `client.session.messages` when it has to resolve
 * the caller's model. Not a row in the fixture DB on purpose: the real lookup
 * is an SDK call against the live server, never a DB read.
 */
export const CALLER_SESSION_ID = "ses_test";

/**
 * Provider/model the fixture's DEFAULT caller history resolves to — the
 * newest assistant message in `defaultCallerMessages()`.
 */
export const CALLER_MODEL = { providerID: "anthropic", modelID: "claude-sonnet-4-5" } as const;

/** `CALLER_MODEL` in the `"provider/model"` form `session_handoff` reports. */
export const CALLER_MODEL_STRING = `${CALLER_MODEL.providerID}/${CALLER_MODEL.modelID}`;

/** One recorded `client.session.create` call, exactly as the plugin made it. */
export interface SessionCreateCall {
  body?: { parentID?: string; title?: string };
  query?: { directory?: string };
}

/**
 * Agent names the fixture's DEFAULT `client.app.agents` reply lists. Includes
 * `"build"`, the agent `toolContext()` reports as the CALLING session's, so a
 * plain handoff (no `agent` arg) validates successfully.
 */
export const DEFAULT_AGENT_NAMES = ["build", "plan", "general"] as const;

/**
 * One `client.app.agents` entry as the real SDK shapes it, reduced to the
 * fields `session_handoff` reads. `mode: "subagent"` or `hidden: true` makes
 * the agent an invalid handoff target; omitted fields count as valid.
 */
export interface FixtureAgent {
  name: string;
  mode?: "primary" | "subagent" | "all";
  hidden?: boolean;
}

/**
 * The default `client.app.agents` reply: one `{ name }` entry per default
 * agent, no `mode`/`hidden`, so all three are valid handoff targets.
 */
export function defaultAgentsResult(): SessionAgentsResult {
  return { data: DEFAULT_AGENT_NAMES.map((name): FixtureAgent => ({ name })) };
}

/** One recorded `client.app.agents` call, exactly as the plugin made it. */
export interface AgentsCall {
  query?: { directory?: string };
}

/**
 * What the mocked `client.app.agents` resolves to (hey-api "fields" shape).
 * `data` is normally a `FixtureAgent[]`, but typed `unknown` on purpose: tests
 * feed it a non-array (fail-open path) or malformed entries (null, `{}`, a
 * non-string `name`) that the plugin must ignore.
 */
export interface SessionAgentsResult {
  data?: unknown;
  error?: unknown;
}

/**
 * One entry of a mocked `client.session.messages` reply. Models both fields
 * `session_handoff` reads out of a history: `info` (model resolution) and
 * `parts` (the hop-marker scan). `parts` is optional — the real payload always
 * has it, but a message without it must be skipped rather than throw, so the
 * default history below deliberately omits it.
 */
export interface FixtureMessage {
  info: { role?: string; providerID?: string; modelID?: string };
  parts?: Array<{ type?: string; text?: string }>;
}

/** One recorded `client.session.messages` call, exactly as the plugin made it. */
export interface SessionMessagesCall {
  path: { id: string };
  query?: { directory?: string };
}

/** What the mocked `client.session.messages` resolves to (hey-api "fields" shape). */
export interface SessionMessagesResult {
  data?: FixtureMessage[];
  error?: unknown;
}

/** One recorded `client.session.promptAsync` call, exactly as the plugin made it. */
export interface SessionPromptAsyncCall {
  path: { id: string };
  body: {
    model?: { providerID: string; modelID: string };
    agent?: string;
    parts: Array<{ type: string; text: string }>;
  };
  query?: { directory?: string };
}

/**
 * What the mocked `client.session.promptAsync` resolves to. The real 204
 * response carries no body, so the success case is `{}` — `data` stays
 * `undefined` and the plugin must not require it.
 */
export interface SessionPromptAsyncResult {
  data?: unknown;
  error?: unknown;
}

/**
 * The default caller history: a user turn, then an assistant turn carrying
 * `CALLER_MODEL`. Enough for `session_handoff` to resolve a model when no
 * `model` argument is given. A fresh array per call, so a test that mutates
 * one cannot leak into the next.
 */
export function defaultCallerMessages(): FixtureMessage[] {
  return [
    { info: { role: "user" } },
    {
      info: {
        role: "assistant",
        providerID: CALLER_MODEL.providerID,
        modelID: CALLER_MODEL.modelID,
      },
    },
  ];
}

/**
 * The hop marker `session_handoff` appends to every prompt it sends, and reads
 * back out of the calling session's history on the next handoff. Kept here so a
 * test never hand-spells the format it is asserting.
 */
export function hopMarker(hop: number, maxHops: number): string {
  return `[session-manager:hop=${hop}/${maxHops}]`;
}

/**
 * A caller history shaped like a session that HAS been handed off: one user
 * message per `text`, each carrying it as a single `type: "text"` part, then
 * `defaultCallerMessages()` so a model still resolves.
 *
 * `text` is the whole part body, so a caller can embed a marker anywhere in it
 * (or several markers, or none).
 */
export function callerMessagesWithTexts(...texts: string[]): FixtureMessage[] {
  return [
    ...texts.map((text) => ({
      info: { role: "user" },
      parts: [{ type: "text", text }],
    })),
    ...defaultCallerMessages(),
  ];
}

/**
 * A caller history that already sits `hop` handoffs deep: one user message
 * carrying `hopMarker(hop, maxHops)`, exactly as `promptAsync` delivered it.
 */
export function callerMessagesAtHop(hop: number, maxHops = 3): FixtureMessage[] {
  return callerMessagesWithTexts(`Do the work.\n\n${hopMarker(hop, maxHops)}`);
}

/**
 * What the mocked `client.session.delete` resolves to. Mirrors the hey-api
 * "fields" shape the real SDK returns: exactly one of `data` / `error` is set.
 */
export interface SessionDeleteResult {
  data?: boolean;
  error?: unknown;
}

export interface FixtureOptions {
  /**
   * Register the fixture directory as `prj_main`'s `worktree`, so the plugin's
   * "current project" resolves to `PROJECTS.main`.
   *
   * Default `true` — normal operation, the scope every tool is designed for.
   *
   * Pass `false` to get the UNSCOPED FALLBACK: the fixture directory matches no
   * project row and the current project is unresolvable. That state is NOT a
   * permission — `session_list` / `session_search` / `session_handoff` still run
   * (and stamp `unscoped: true`), while every `sessionId`-scoped tool refuses
   * any session that names an owning project. Only opt in when the fallback
   * itself is what the suite is testing.
   */
  registerProject?: boolean;
  /**
   * Written verbatim to `<directory>/.opencode/session-manager.jsonc` before
   * the plugin boots. An object is JSON-stringified. Omit for schema defaults
   * (cross-project disabled).
   */
  settings?: Record<string, unknown> | string;
  /**
   * Linked-worktree directories to record in `project.sandboxes`, keyed by
   * project id (e.g. `{ [PROJECTS.main]: [linkedDir] }`). Stored as a JSON
   * array, like OpenCode does. Projects not listed keep the default `'[]'`.
   * The directories are NOT created: the caller makes them when a test needs
   * them to exist on disk.
   */
  sandboxes?: Record<string, string[]>;
}

export interface Fixture {
  /** Temp directory acting as the project root (holds `.opencode/`). */
  directory: string;
  /** Path of the fixture database file. */
  dbPath: string;
  /** The injected handle, so error-path tests can restore it. */
  db: SqlDatabase;
  /** The plugin tools, keyed by tool name. */
  tools: Record<string, FixtureTool>;
  /** Every `client.app.log` body the plugin emitted. */
  logs: Array<Record<string, unknown>>;
  /** Session ids passed to the mocked `client.session.delete`, in call order. */
  deleted: string[];
  /** Every `client.session.create` call the plugin made, in call order. */
  created: SessionCreateCall[];
  /** Every `client.session.promptAsync` call the plugin made, in call order. */
  prompted: SessionPromptAsyncCall[];
  /** Every `client.session.messages` call the plugin made, in call order. */
  messagesCalls: SessionMessagesCall[];
  /** Every `client.app.agents` call the plugin made, in call order. */
  agentsCalls: AgentsCall[];
  /**
   * Swap what the mocked `client.app.agents` returns. Defaults to
   * `defaultAgentsResult()` (build, plan, general). Pass `{ data: [...] }` to
   * override the list, `{ error }` for an SDK error payload, or a non-array
   * `data` for an unusable reply.
   */
  setAgentsResult(result: SessionAgentsResult): void;
  /** Make the mocked `client.app.agents` reject instead of resolve. */
  setAgentsRejection(error: unknown | null): void;
  /**
   * Remove `client.app` entirely (`true`), like an SDK client that predates
   * `app.agents`. Note this also silences `client.app.log`, so `logs` stays
   * empty while omitted. Defaults to `false`.
   */
  setAppOmitted(omitted: boolean): void;
  /** Swap what the mocked `client.session.delete` returns. Defaults to `{ data: true }`. */
  setDeleteResult(result: SessionDeleteResult): void;
  /** Make the mocked `client.session.delete` reject instead of resolve (network failure). */
  setDeleteRejection(error: unknown | null): void;
  /**
   * Swap what the mocked `client.session.messages` returns.
   * Defaults to `{ data: defaultCallerMessages() }`.
   */
  setMessagesResult(result: SessionMessagesResult): void;
  /** Make the mocked `client.session.messages` reject instead of resolve. */
  setMessagesRejection(error: unknown | null): void;
  /**
   * Swap what the mocked `client.session.promptAsync` returns.
   * Defaults to `{}` — the real endpoint answers 204 with no body.
   */
  setPromptAsyncResult(result: SessionPromptAsyncResult): void;
  /** Make the mocked `client.session.promptAsync` reject instead of resolve. */
  setPromptAsyncRejection(error: unknown | null): void;
  /**
   * Clear every recorded SDK call and restore the default results/rejections.
   * Call it in `beforeEach` when a suite reuses one fixture across tests.
   */
  resetSessionMocks(): void;
  cleanup(): void;
}

export interface FixtureTool {
  description: string;
  args: Record<string, unknown>;
  execute(args: unknown, context: unknown): Promise<string>;
}

function seed(
  db: Database.Database,
  mainWorktree: string,
  sandboxes: Record<string, string[]> = {}
): void {
  db.exec(FIXTURE_SCHEMA);

  const insertProject = db.prepare(
    `INSERT INTO project (id, worktree, time_created, time_updated, sandboxes)
     VALUES (?, ?, ?, ?, ?)`
  );
  const sandboxesOf = (projectId: string): string => JSON.stringify(sandboxes[projectId] ?? []);
  insertProject.run(PROJECTS.main, mainWorktree, T0, T0 + 900_000, sandboxesOf(PROJECTS.main));
  insertProject.run(PROJECTS.other, PROJECT_PATHS.other, T0, T0 + 100_000, sandboxesOf(PROJECTS.other));
  insertProject.run(PROJECTS.empty, PROJECT_PATHS.empty, T0, T0, sandboxesOf(PROJECTS.empty));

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
 * Exported so other suites can build their own throwaway databases.
 */
export function asSqlDatabase(handle: Database.Database, path: string): SqlDatabase {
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
export async function createFixture(options: FixtureOptions = {}): Promise<Fixture> {
  const { registerProject = true, settings, sandboxes } = options;

  const directory = mkdtempSync(join(tmpdir(), "session-manager-tools-"));
  const dbPath = join(directory, "fixture.db");

  // Isolate the GLOBAL settings file: `loadSettings` resolves
  // `~/.config/opencode/session-manager.jsonc` from HOME/USERPROFILE at call
  // time, so an empty fake home guarantees the defaults under test.
  const fakeHome = join(directory, "home");
  mkdirSync(fakeHome, { recursive: true });
  const envBackup = { home: process.env.HOME, userProfile: process.env.USERPROFILE };
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;

  if (settings !== undefined) {
    mkdirSync(join(directory, ".opencode"), { recursive: true });
    writeFileSync(
      join(directory, ".opencode", "session-manager.jsonc"),
      typeof settings === "string" ? settings : JSON.stringify(settings, null, 2),
      "utf8"
    );
  }
  resetSettingsCache();

  // `session_handoff` refuses to create a session in a project's main
  // `worktree` that is missing on disk, so every seeded worktree must exist.
  // (`cleanup()` removes PROJECT_ROOT, which holds all of them.)
  for (const projectPath of Object.values(PROJECT_PATHS)) {
    mkdirSync(projectPath, { recursive: true });
  }

  const handle = new Database(dbPath);
  seed(handle, registerProject ? directory : PROJECT_PATHS.unregisteredMain, sandboxes);

  const db = asSqlDatabase(handle, dbPath);
  __setDb(db);

  const logs: Array<Record<string, unknown>> = [];
  const deleted: string[] = [];
  const created: SessionCreateCall[] = [];
  const prompted: SessionPromptAsyncCall[] = [];
  const messagesCalls: SessionMessagesCall[] = [];
  const agentsCalls: AgentsCall[] = [];
  const agentsState: {
    result: SessionAgentsResult;
    rejection: unknown | null;
    appOmitted: boolean;
  } = {
    result: defaultAgentsResult(),
    rejection: null,
    appOmitted: false,
  };
  const deleteState: { result: SessionDeleteResult; rejection: unknown | null } = {
    result: { data: true },
    rejection: null,
  };
  const messagesState: { result: SessionMessagesResult; rejection: unknown | null } = {
    result: { data: defaultCallerMessages() },
    rejection: null,
  };
  const promptState: { result: SessionPromptAsyncResult; rejection: unknown | null } = {
    result: {},
    rejection: null,
  };

  const app = {
    log: async (options: { body: Record<string, unknown> }) => {
      logs.push(options.body);
      return { data: true };
    },
    // The agents configured for the instance `query.directory` selects. Records
    // the full call: `query.directory` is the proof of WHICH project's agent
    // list the handoff was validated against.
    agents: async (options?: AgentsCall) => {
      agentsCalls.push(options ?? {});
      if (agentsState.rejection !== null) {
        throw agentsState.rejection;
      }
      return agentsState.result;
    },
  };

  const client = {
    // A getter, not a plain property: the plugin keeps this same object and
    // reads `client.app` per call, so `setAppOmitted` takes effect mid-suite.
    get app() {
      return agentsState.appOmitted ? undefined : app;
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
      create: async (options: SessionCreateCall) => {
        created.push(options);
        return {
          data: {
            id: CREATED_SESSION_ID,
            projectID: "prj_main",
            directory: options.query?.directory ?? directory,
            title: options.body?.title ?? "",
          },
        };
      },
      // The CALLING session's history, used by session_handoff to resolve the
      // caller's model. Server-side in reality, so the fixture DB is not
      // consulted: the reply is whatever `setMessagesResult` last installed.
      messages: async (options: SessionMessagesCall) => {
        messagesCalls.push(options);
        if (messagesState.rejection !== null) {
          throw messagesState.rejection;
        }
        return messagesState.result;
      },
      // Sending the handoff prompt. Records the full call — `path`, `body`
      // (model + parts) and `query` — because that recording IS the proof of
      // which model and which directory the prompt was addressed at.
      promptAsync: async (options: SessionPromptAsyncCall) => {
        prompted.push(options);
        if (promptState.rejection !== null) {
          throw promptState.rejection;
        }
        return promptState.result;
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
    created,
    prompted,
    messagesCalls,
    agentsCalls,
    setAgentsResult(result: SessionAgentsResult) {
      agentsState.result = result;
    },
    setAgentsRejection(error: unknown | null) {
      agentsState.rejection = error;
    },
    setAppOmitted(omitted: boolean) {
      agentsState.appOmitted = omitted;
    },
    setDeleteResult(result: SessionDeleteResult) {
      deleteState.result = result;
    },
    setDeleteRejection(error: unknown | null) {
      deleteState.rejection = error;
    },
    setMessagesResult(result: SessionMessagesResult) {
      messagesState.result = result;
    },
    setMessagesRejection(error: unknown | null) {
      messagesState.rejection = error;
    },
    setPromptAsyncResult(result: SessionPromptAsyncResult) {
      promptState.result = result;
    },
    setPromptAsyncRejection(error: unknown | null) {
      promptState.rejection = error;
    },
    resetSessionMocks() {
      created.length = 0;
      deleted.length = 0;
      prompted.length = 0;
      messagesCalls.length = 0;
      agentsCalls.length = 0;
      agentsState.result = defaultAgentsResult();
      agentsState.rejection = null;
      agentsState.appOmitted = false;
      deleteState.result = { data: true };
      deleteState.rejection = null;
      messagesState.result = { data: defaultCallerMessages() };
      messagesState.rejection = null;
      promptState.result = {};
      promptState.rejection = null;
    },
    cleanup() {
      __setDb(null);
      __setArchiveIndexPath(null);
      resetLogger();
      resetSettingsCache();
      if (envBackup.home === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = envBackup.home;
      }
      if (envBackup.userProfile === undefined) {
        delete process.env.USERPROFILE;
      } else {
        process.env.USERPROFILE = envBackup.userProfile;
      }
      handle.close();
      rmSync(directory, { recursive: true, force: true });
      // Anything a tool wrote under another project's worktree (exports) goes
      // with it. Recreated on demand by the next fixture in this file.
      rmSync(PROJECT_ROOT, { recursive: true, force: true });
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

/**
 * Where a stubbed `ToolContext` takes its `directory` from: the fixture whose
 * worktree the call is made in (the normal case), or an explicit absolute path
 * (another project's worktree, or a directory no project owns).
 */
export type ToolContextDirectory = Pick<Fixture, "directory"> | string;

/**
 * The `ToolContext` OpenCode passes as `execute`'s second argument, stubbed.
 *
 * THE CONTRACT: every tool resolves "the current project" from
 * `ToolContext.directory` — the CALLING invocation's own directory, freshly,
 * on every single call. Nothing is read from the plugin-init hook's
 * `directory`, and there is no module-level copy of it (see CHANGELOG 0.4.0,
 * Defect A: a module global assigned once at init made every tool report the
 * launch project's sessions instead of the caller's). So the directory passed
 * here IS the project under test, and it is deliberately NOT optional:
 *
 * - `toolContext(fixture)`            — call made in the fixture's own worktree
 * - `toolContext(PROJECT_PATHS.other)` — call made in another project's worktree
 * - `toolContext(someUnownedDir)`      — call made where no project matches
 *
 * Three runtime guards keep a future test from silently resolving the wrong
 * project (type-level ones are not enough: `pnpm typecheck` only covers
 * `src/**`, and vitest transpiles tests without checking them):
 *
 * 1. the directory argument is REQUIRED and must be a non-empty string;
 * 2. the bare OS temp ROOT is rejected by name — that exact value was this
 *    helper's old default, and it matches no seeded project, so it would
 *    quietly push every tool into the unscoped fallback;
 * 3. `overrides` may not carry `directory`/`worktree`, so the first argument
 *    stays the single source of truth.
 *
 * Typed as `ToolContext` so the stub breaks loudly if the SDK's shape changes.
 * `overrides` exists for the one-off cases (e.g. a different `sessionID`).
 */
export function toolContext(
  from: ToolContextDirectory,
  overrides: Omit<Partial<ToolContext>, "directory" | "worktree"> = {}
): ToolContext {
  const directory = typeof from === "string" ? from : from?.directory;

  if (typeof directory !== "string" || directory.length === 0) {
    throw new Error(
      "toolContext() needs the directory the call is made in: pass the fixture " +
        "(toolContext(fixture)) or an absolute path (toolContext(PROJECT_PATHS.other)). " +
        "Every tool resolves its project from ToolContext.directory, per call."
    );
  }

  if (resolve(directory).toLowerCase() === resolve(tmpdir()).toLowerCase()) {
    throw new Error(
      `toolContext() refuses the bare OS temp root (${directory}): no seeded project owns it, ` +
        "so every tool would fall into the unscoped fallback and the test would assert " +
        "nothing about project scoping. Pass the fixture, or a seeded project's worktree."
    );
  }

  if ("directory" in overrides || "worktree" in overrides) {
    throw new Error(
      "toolContext() overrides must not set directory/worktree: pass the directory as the " +
        "first argument instead, so one value drives both fields."
    );
  }

  return {
    sessionID: CALLER_SESSION_ID,
    messageID: "msg_test",
    agent: "build",
    directory,
    worktree: directory,
    abort: new AbortController().signal,
    metadata: () => {
      /* the plugin never reports tool metadata */
    },
    ask: async () => {
      /* the plugin never asks for a permission */
    },
    ...overrides,
  };
}
