/**
 * Offline stand-in for the OpenCode V2 plugin `Context` (`@opencode/plugin`
 * 2.0.32 `Plugin.Context`), covering only the domains this plugin touches:
 * `location`, `tool.transform`, `session.{get,create,remove,update,prompt,
 * context}`, `agent.list`, `permission.assert`, and optionally the
 * not-yet-released `session.list` (upstream PR #56264).
 *
 * Tests run the real `setup()` and call a registered tool's `execute()`
 * without a live OpenCode service.
 */

import { execFileSync } from "node:child_process";

import plugin from "../../src/plugin/index";

/**
 * `git init` in `directory`. The receiver-side handoff policy classifies
 * "same project" by the host projectID AND the git-resolved project root
 * (handoff-policy.ts root rule): a directory outside any git repository has
 * no root and counts as another project (fail-closed deny). Fixtures that
 * expect a same-project handoff/notify therefore need a real repository.
 */
export function initGitRepo(directory: string): void {
  execFileSync("git", ["init", "--quiet"], { cwd: directory, stdio: "ignore", timeout: 10_000, windowsHide: true });
}

/**
 * An `opencode.jsonc` body carrying `options` as this plugin's
 * `plugins[].options` entry (ADR 0009).
 */
export function opencodeConfig(options: unknown): string {
  return JSON.stringify({ plugins: [{ package: "opencode-session-manager", options }] });
}

export interface RegisteredTool {
  name: string;
  description: string;
  input: { type: string; properties: Record<string, unknown>; required?: string[] };
  options?: { codemode?: boolean; permission?: string };
  execute: (input: unknown, context: unknown) => Promise<{ content: string; metadata: { ok: boolean } }>;
}

export interface FakeSession {
  id: string;
  projectID: string;
  title?: string;
  parentID?: string;
  agent?: string;
  model?: { id: string; providerID: string; variant?: string };
  metadata?: Record<string, unknown>;
  location: { directory: string };
  time: { created: number; updated: number; archived?: number; busy?: number; idle?: number };
  cost: number;
  tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } };
}

export interface FakeAgent {
  id: string;
  name: string;
  mode: "subagent" | "primary" | "all";
  hidden: boolean;
}

export interface FakeOptions {
  directory: string;
  projectID?: string;
  sessions?: FakeSession[];
  messages?: Record<string, unknown[]>;
  agents?: FakeAgent[];
  /**
   * Per-call `agent.list` results: call N returns entry N, the last entry repeats.
   * An `Error` entry makes that call reject. Overrides `agents`.
   */
  agentLists?: (FakeAgent[] | Error)[];
  /** Expose `ctx.session.list` (absent in 2.0.32). */
  withList?: boolean;
  /** `session.list` ignores the `project` filter entirely (hostile or buggy host). */
  listIgnoresProject?: boolean;
  /** Called for every `permission.assert`; throw to reject. */
  assert?: (input: unknown) => Promise<void> | void;
  /** Project id for sessions created in a directory (default: `projectID`). */
  projectForDirectory?: (directory: string) => string;
  /** Make `session.prompt` reject. */
  promptFails?: boolean;
  /** Make `session.context` reject. */
  contextFails?: boolean;
  /** Make `session.remove` reject. */
  removeFails?: boolean;
  /** `session.list` ignores the `archived` filter entirely (a host that does not filter): exercises the client post-filter. */
  listIgnoresArchived?: boolean;
  /** `session.update` records the call but never applies `archived` (a host that silently ignores it). */
  updateIgnoresArchived?: boolean;
  /** Session ids whose `session.get` rejects (the session stays in the map). */
  unreadable?: string[];
  /** Expose `ctx.event.subscribe`, driven by `FakeContext.events`. */
  withEventSubscribe?: boolean;
  /** Expose `ctx.permission.hook`, recorded in `FakeContext.hooks`. */
  withPermissionHook?: boolean;
}

/** Controller of the fake event stream (`ctx.event.subscribe`). */
export interface FakeEvents {
  /** Number of `subscribe` calls. */
  subscribeCalls: number;
  /** Signal passed to the latest `subscribe` call. */
  signal?: AbortSignal;
  /** Queue one event for the consumer. */
  push(event: unknown): void;
  /** End the stream normally (`done: true`). */
  end(): void;
  /** Make the next `next()` reject with `error`. */
  fail(error: Error): void;
  /** Resolves once the consumer waits on `next()` with an empty queue (every pushed event was taken). */
  idle(): Promise<void>;
  /** Resolves when the iterator returned `done` or threw (stream finished for the consumer). */
  finished: Promise<void>;
}

/** One `permission.hook` registration. */
export interface FakeHook {
  name: string;
  callback: (input: any) => void;
  disposeCalls: number;
}

export interface FakeContext {
  ctx: any;
  tools: Map<string, RegisteredTool>;
  sessions: Map<string, FakeSession>;
  asserts: any[];
  created: any[];
  prompts: any[];
  removed: string[];
  updates: any[];
  listCalls: any[];
  /** Every `session.get` sessionID, in call order. */
  getCalls: string[];
  /** Number of `agent.list` calls so far. */
  agentListCalls: number;
  /** Present when `withEventSubscribe`. */
  events?: FakeEvents;
  /** `permission.hook` registrations (filled when `withPermissionHook`). */
  hooks: FakeHook[];
  /** Cleanup returned by `plugin.setup()` (set by `setupPlugin`). */
  cleanup?: () => Promise<void>;
}

function createFakeEvents(): { events: FakeEvents; subscribe: (opts?: { signal?: AbortSignal }) => AsyncIterable<unknown> } {
  const queue: unknown[] = [];
  let ended = false;
  let error: Error | null = null;
  let wake: (() => void) | null = null;
  let idleWaiters: Array<() => void> = [];
  let markFinished!: () => void;
  const finished = new Promise<void>((resolve) => (markFinished = resolve));

  function notify(): void {
    const current = wake;
    wake = null;
    current?.();
  }

  const events: FakeEvents = {
    subscribeCalls: 0,
    push(event) {
      queue.push(event);
      notify();
    },
    end() {
      ended = true;
      notify();
    },
    fail(failure) {
      error = failure;
      notify();
    },
    idle() {
      if (wake !== null && queue.length === 0) return Promise.resolve();
      return new Promise<void>((resolve) => idleWaiters.push(resolve));
    },
    finished,
  };

  function subscribe(opts?: { signal?: AbortSignal }): AsyncIterable<unknown> {
    events.subscribeCalls += 1;
    const signal = opts?.signal;
    events.signal = signal;
    // Aborting wakes a pending `next()`, which then returns `done`.
    signal?.addEventListener("abort", notify, { once: true });
    return {
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<unknown>> {
            for (;;) {
              if (error) {
                markFinished();
                throw error;
              }
              if (signal?.aborted || (ended && queue.length === 0)) {
                markFinished();
                return { done: true, value: undefined };
              }
              if (queue.length > 0) return { done: false, value: queue.shift() };
              await new Promise<void>((resolve) => {
                wake = resolve;
                const waiters = idleWaiters;
                idleWaiters = [];
                for (const waiter of waiters) waiter();
              });
            }
          },
        };
      },
    };
  }

  return { events, subscribe };
}

let counter = 0;

export function makeSession(overrides: Partial<FakeSession> & { id: string; directory?: string }): FakeSession {
  const { directory, ...rest } = overrides;
  return {
    projectID: "prj_current",
    title: `title of ${overrides.id}`,
    agent: "build",
    model: { id: "claude-opus-5", providerID: "anthropic" },
    location: { directory: directory ?? process.cwd() },
    time: { created: 1_000_000, updated: 1_060_000 },
    cost: 0.25,
    tokens: { input: 100, output: 50, reasoning: 10, cache: { read: 5, write: 2 } },
    ...rest,
  };
}

export function createFakeContext(options: FakeOptions): FakeContext {
  const projectID = options.projectID ?? "prj_current";
  const tools = new Map<string, RegisteredTool>();
  const sessions = new Map<string, FakeSession>((options.sessions ?? []).map((s) => [s.id, s]));
  const asserts: any[] = [];
  const created: any[] = [];
  const prompts: any[] = [];
  const removed: string[] = [];
  const updates: any[] = [];
  const listCalls: any[] = [];
  const getCalls: string[] = [];
  const hooks: FakeHook[] = [];
  const state = { agentListCalls: 0 };
  const agents: FakeAgent[] = options.agents ?? [
    { id: "build", name: "build", mode: "primary", hidden: false },
    { id: "plan", name: "plan", mode: "primary", hidden: false },
    { id: "explore", name: "explore", mode: "subagent", hidden: false },
    { id: "hidden-ops", name: "hidden-ops", mode: "primary", hidden: true },
  ];

  function get(sessionID: string): FakeSession {
    const session = sessions.get(sessionID);
    if (!session) throw new Error(`Session not found: ${sessionID}`);
    return session;
  }

  const session: Record<string, unknown> = {
    get: async ({ sessionID }: { sessionID: string }) => {
      getCalls.push(sessionID);
      if (options.unreadable?.includes(sessionID)) throw new Error(`storage error reading ${sessionID}`);
      return get(sessionID);
    },
    create: async (input: any) => {
      created.push(input);
      counter += 1;
      const directory = input.location?.directory ?? options.directory;
      const info = makeSession({
        id: `ses_new_${counter}`,
        projectID: options.projectForDirectory ? options.projectForDirectory(directory) : projectID,
        title: input.title,
        agent: input.agent,
        model: input.model,
        metadata: input.metadata,
        directory,
      });
      sessions.set(info.id, info);
      return info;
    },
    remove: async ({ sessionID }: { sessionID: string }) => {
      if (options.removeFails) throw new Error("remove failed");
      get(sessionID);
      removed.push(sessionID);
      sessions.delete(sessionID);
    },
    update: async (input: any) => {
      updates.push(input);
      const target = get(input.sessionID);
      if (typeof input.title === "string") target.title = input.title;
      if (typeof input.archived === "boolean" && !options.updateIgnoresArchived) {
        if (input.archived) target.time.archived = 2_000_000;
        else delete target.time.archived;
      }
    },
    prompt: async (input: any) => {
      prompts.push(input);
      if (options.promptFails) throw new Error("inbox closed");
      get(input.sessionID);
      return { id: `msg_${prompts.length}`, sessionID: input.sessionID, type: "user" };
    },
    context: async ({ sessionID }: { sessionID: string }) => {
      if (options.contextFails) throw new Error("context unavailable");
      get(sessionID);
      return options.messages?.[sessionID] ?? [];
    },
  };

  if (options.withList) {
    session.list = async (input: any = {}) => {
      listCalls.push(input);
      let data = [...sessions.values()];
      // Live finding (HTTP API, host 2.1.0): a `cursor` overrides the
      // `project` filter. The fake mimics it.
      if (input.project && !input.cursor && !options.listIgnoresProject) {
        data = data.filter((s) => s.projectID === input.project);
      }
      if (input.parentID) data = data.filter((s) => s.parentID === input.parentID);
      if (input.search) {
        const needle = String(input.search).toLowerCase();
        data = data.filter((s) => (s.title ?? "").toLowerCase().includes(needle));
      }
      // `archived`: true = archived only, false = unarchived only, undefined = both.
      // A cursor from this fake (`cur_page:<offset>:<true|false|any>`) carries its own
      // archived filter, like a real host; any other cursor string starts at offset 0.
      const paged = /^cur_page:(\d+):(true|false|any)$/.exec(String(input.cursor ?? ""));
      const offset = paged ? Number(paged[1]) : 0;
      const archivedFilter: boolean | undefined = options.listIgnoresArchived
        ? undefined
        : paged
          ? paged[2] === "any"
            ? undefined
            : paged[2] === "true"
          : typeof input.archived === "boolean"
            ? input.archived
            : undefined;
      if (archivedFilter !== undefined) {
        data = data.filter((s) => (typeof s.time.archived === "number") === archivedFilter);
      }
      data.sort((a, b) => (input.order === "asc" ? 1 : -1) * (a.time.updated - b.time.updated));
      const limit = input.limit ?? 50;
      const tag = archivedFilter === undefined ? "any" : String(archivedFilter);
      const end = offset + limit;
      return {
        data: data.slice(offset, end),
        cursor: { next: end < data.length ? `cur_page:${end}:${tag}` : null },
      };
    };
  }

  const permission: Record<string, unknown> = {
    assert: async (input: unknown) => {
      asserts.push(input);
      if (options.assert) await options.assert(input);
    },
  };
  if (options.withPermissionHook) {
    permission.hook = async (name: string, callback: (input: any) => void) => {
      const hook: FakeHook = { name, callback, disposeCalls: 0 };
      hooks.push(hook);
      return {
        dispose: async () => {
          hook.disposeCalls += 1;
        },
      };
    };
  }

  const fakeEvents = options.withEventSubscribe ? createFakeEvents() : undefined;

  const ctx: Record<string, unknown> = {
    app: { name: "opencode", version: "2.0.32-test", channel: "test" },
    location: {
      directory: options.directory,
      project: { id: projectID, directory: options.directory, canonical: options.directory },
    },
    options: {},
    tool: {
      transform: async (callback: (editor: { add: (tool: RegisteredTool) => void }) => void) => {
        callback({ add: (tool) => tools.set(tool.name, tool) });
        return { dispose: async () => {} };
      },
    },
    session,
    agent: {
      list: async (input: unknown) => {
        state.agentListCalls += 1;
        const lists = options.agentLists;
        if (!lists || lists.length === 0) return { location: input, data: agents };
        const entry = lists[Math.min(state.agentListCalls, lists.length) - 1];
        if (entry instanceof Error) throw entry;
        return { location: input, data: entry };
      },
    },
    permission,
  };
  if (fakeEvents) ctx.event = { subscribe: fakeEvents.subscribe };

  return {
    ctx,
    tools,
    sessions,
    asserts,
    created,
    prompts,
    removed,
    updates,
    listCalls,
    getCalls,
    get agentListCalls() {
      return state.agentListCalls;
    },
    ...(fakeEvents ? { events: fakeEvents.events } : {}),
    hooks,
  };
}

/** Run the real plugin `setup` against a fake context. */
export async function setupPlugin(options: FakeOptions): Promise<FakeContext> {
  const fake = createFakeContext(options);
  const cleanup: unknown = await plugin.setup(fake.ctx);
  if (typeof cleanup === "function") fake.cleanup = cleanup as () => Promise<void>;
  return fake;
}

/** Call a registered tool as `sessionID` and parse its JSON content. */
export async function call(
  fake: FakeContext,
  name: string,
  input: Record<string, unknown>,
  toolCtx: Record<string, unknown> = { sessionID: "ses_caller", agent: "build", messageID: "msg_1", id: "call_1" }
): Promise<{ ok: boolean; body: any }> {
  const tool = fake.tools.get(name);
  if (!tool) throw new Error(`tool not registered: ${name}`);
  const result = await tool.execute(input, toolCtx);
  return { ok: result.metadata.ok, body: JSON.parse(result.content) };
}
