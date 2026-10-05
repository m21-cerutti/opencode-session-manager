/**
 * Phase A8 - opt-in LIVE suite: `session_handoff` agent behaviour against a
 * real `opencode serve` (ADR-0005 verification).
 *
 * Run:  $env:OPENCODE_LIVE = "1"; pnpm test:live        (pwsh)
 *       OPENCODE_LIVE=1 pnpm test:live                   (POSIX)
 * Optional: OPENCODE_TEST_MODEL=provider/model to put handoff sessions on a
 * real model (default: a sentinel model, so no LLM is ever called).
 *
 * How the tool runs, and why: see tests/live/helpers/live-server.ts. In short,
 * the BUILT bundle executes in this process with a real SDK client. (L7
 * separately asserts the CLI can execute the bundle's DB-reading tools.)
 *
 * Every session this file creates lives in the dedicated fixture project and
 * is deleted in afterAll (and swept again at the next run's start).
 */

import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { OpencodeClient } from "@opencode-ai/sdk";

import { dbPathCandidates } from "../../src/runtime/config";
import {
  CONTEXT_PROBE_TOOL,
  createFixtureProject,
  createIsolatedConfigHome,
  canonicalDirectory,
  createLinkedWorktree,
  FIXTURE_DIR,
  LIVE,
  LIVE_TEST_MODEL,
  liveToolContext,
  listFixtureSessions,
  loadBuiltPlugin,
  NO_LLM_MODEL,
  removeLinkedWorktree,
  rmWithRetry,
  runDebugTool,
  sameDirectory,
  startLiveServer,
  sweepFixtureSessions,
  waitForUserMessage,
  type LiveServer,
  type LiveTool,
} from "./helpers/live-server";

/** Reduced `client.app.agents` entry: exactly the fields ADR-0005 reads. */
interface ObservedAgent {
  name: string;
  mode: unknown;
  hidden: unknown;
  native: unknown;
  keys: string[];
}

interface HandoffResult {
  error?: string;
  sessionId?: string;
  agent?: string;
  model?: string;
  sentPrompt?: string;
}

const UNKNOWN_AGENT = "live-test-no-such-agent";

describe.skipIf(!LIVE)("live: session_handoff on a real opencode server (A8)", () => {
  let server: LiveServer;
  let client: OpencodeClient;
  let tools: Record<string, LiveTool>;
  let callerId: string;
  let agents: ObservedAgent[] = [];

  async function handoff(args: Record<string, unknown>, agent = "build"): Promise<HandoffResult> {
    const raw = await tools.session_handoff.execute(args, liveToolContext(callerId, agent));
    return JSON.parse(raw) as HandoffResult;
  }

  async function sessionCount(): Promise<number> {
    return (await listFixtureSessions(client)).length;
  }

  /** A real model is spending tokens: stop it once the message is proven. */
  async function stopIfRealModel(sessionId: string): Promise<void> {
    if (LIVE_TEST_MODEL !== NO_LLM_MODEL) {
      await client.session.abort({ path: { id: sessionId }, query: { directory: FIXTURE_DIR } });
    }
  }

  function pickAgent(predicate: (a: ObservedAgent) => boolean, preferred: string[]): ObservedAgent | undefined {
    const matching = agents.filter(predicate);
    return preferred.map((name) => matching.find((a) => a.name === name)).find(Boolean) ?? matching[0];
  }

  beforeAll(async () => {
    await createFixtureProject();
    server = await startLiveServer(FIXTURE_DIR);
    client = server.client;

    const leftovers = await sweepFixtureSessions(client);
    if (leftovers.length > 0) console.info(`[live] swept ${leftovers.length} leftover fixture session(s)`);

    tools = await loadBuiltPlugin(client, FIXTURE_DIR);

    // The CALLING session: real, empty (hop 0), never prompted.
    const caller = await client.session.create({
      body: { title: "live-test caller" },
      query: { directory: FIXTURE_DIR },
    });
    if (!caller.data?.id) throw new Error(`[live] could not create the caller session: ${JSON.stringify(caller.error)}`);
    callerId = caller.data.id;

    const listed = await client.app.agents({ query: { directory: FIXTURE_DIR } });
    agents = (listed.data ?? []).map((a) => {
      const entry = a as unknown as Record<string, unknown>;
      return {
        name: String(entry.name),
        mode: entry.mode,
        hidden: entry.hidden,
        native: entry.native,
        keys: Object.keys(entry),
      };
    });
    console.info(`[live] server ${server.url}, fixture ${FIXTURE_DIR}, model ${LIVE_TEST_MODEL}`);
  });

  afterAll(async () => {
    if (client) {
      const deleted = await sweepFixtureSessions(client).catch((error) => {
        console.warn(`[live] session sweep failed: ${String(error)}`);
        return [];
      });
      console.info(`[live] deleted ${deleted.length} fixture session(s)`);
    }
    await server?.stop();
    await rmWithRetry(FIXTURE_DIR);
  });

  test("L0: the real server loaded the built bundle (session_* tools registered)", async () => {
    const ids = await client.tool.ids({ query: { directory: FIXTURE_DIR } });
    expect(ids.error, JSON.stringify(ids.error)).toBeUndefined();
    expect(ids.data).toEqual(expect.arrayContaining(["session_handoff", "session_list"]));
  });

  test("L1: client.app.agents entries carry name + mode, and hidden on hidden built-ins", () => {
    const shape = agents.map((a) => `${a.name}: mode=${JSON.stringify(a.mode)} hidden=${JSON.stringify(a.hidden)} native=${JSON.stringify(a.native)}`);
    const keys = [...new Set(agents.flatMap((a) => a.keys))].sort();
    console.info(`[live][L1] OBSERVED app.agents (${agents.length} entries), keys seen: ${keys.join(", ")}\n  ${shape.join("\n  ")}`);

    expect(agents.length).toBeGreaterThan(0);
    for (const agent of agents) {
      expect(typeof agent.name).toBe("string");
      expect(["primary", "subagent", "all"]).toContain(agent.mode);
    }
    // ADR-0005 reads `hidden === true`. Native hidden built-ins must carry it.
    for (const name of ["compaction", "title", "summary"]) {
      const builtIn = agents.find((a) => a.name === name && a.native === true);
      if (builtIn) expect(builtIn.hidden, `${name}.hidden`).toBe(true);
    }
  });

  test("L2: a valid primary agent -> new session whose first user message runs as that agent", async () => {
    const primary = pickAgent((a) => a.mode === "primary" && a.hidden !== true, ["build", "plan"]);
    expect(primary, "no visible primary agent on the live server").toBeDefined();
    const before = await sessionCount();

    const result = await handoff({ title: "live-test L2", prompt: "live-test L2 prompt", agent: primary!.name, model: LIVE_TEST_MODEL });
    expect(result.error, result.error).toBeUndefined();
    expect(result.sessionId).toMatch(/^ses_/);
    expect(result.agent).toBe(primary!.name);
    expect(await sessionCount()).toBe(before + 1);

    const message = await waitForUserMessage(client, result.sessionId!);
    await stopIfRealModel(result.sessionId!);
    expect(message, "the handoff session never recorded a user message").not.toBeNull();
    expect(message!.agent).toBe(primary!.name);
    expect(message!.text).toContain("live-test L2 prompt");
    expect(message!.text).toMatch(/\[session-manager:hop=1\/\d+\]/);
    const [providerID, ...rest] = LIVE_TEST_MODEL.split("/");
    expect(message!.model).toEqual({ providerID, modelID: rest.join("/") });
  });

  test("L3: an unknown agent -> hard error, no session created", async () => {
    const before = await sessionCount();
    const result = await handoff({ title: "live-test L3", prompt: "never sent", agent: UNKNOWN_AGENT, model: LIVE_TEST_MODEL });
    expect(result.error).toMatch(new RegExp(`^Unknown agent "${UNKNOWN_AGENT}"\\. Available agents: `));
    expect(result.sessionId).toBeUndefined();
    expect(await sessionCount()).toBe(before);
  });

  test("L4: a subagent (and a hidden agent) -> refused, no session created", async () => {
    const sub = pickAgent((a) => a.mode === "subagent", ["general", "explore"]);
    expect(sub, "no subagent on the live server").toBeDefined();
    const hidden = pickAgent((a) => a.hidden === true, ["compaction", "title", "summary"]);

    for (const target of [sub!, ...(hidden ? [hidden] : [])]) {
      const before = await sessionCount();
      const result = await handoff({ title: "live-test L4", prompt: "never sent", agent: target.name, model: LIVE_TEST_MODEL });
      expect(result.error).toMatch(
        new RegExp(`^Agent "${target.name}" cannot be used for a handoff: it is a subagent or hidden agent\\.`)
      );
      expect(await sessionCount()).toBe(before);
    }
    if (!hidden) console.info("[live][L4] no hidden agent listed; hidden case not exercised");
  });

  test("L5: no agent arg -> inherits the calling session's agent (context.agent, observed via the CLI)", async () => {
    const inheritFrom = pickAgent((a) => a.mode !== "subagent" && a.hidden !== true && a.name !== "build", ["plan"]);
    expect(inheritFrom, "need a visible primary agent other than build").toBeDefined();

    // Half 1, no LLM: OpenCode itself builds ToolContext for a tool call made
    // as `inheritFrom`. The probe plugin echoes `context.agent` back.
    const probe = runDebugTool(FIXTURE_DIR, inheritFrom!.name, CONTEXT_PROBE_TOOL, {});
    expect(probe.output, `probe tool produced no result envelope:\n${probe.raw}`).not.toBeNull();
    const observed = JSON.parse(probe.output!) as { agent: string; sessionID: string };
    console.info(`[live][L5] opencode debug agent ${inheritFrom!.name} -> ToolContext.agent=${JSON.stringify(observed.agent)}`);
    expect(observed.agent).toBe(inheritFrom!.name);

    // Half 2: that exact context.agent, no `agent` arg -> the new session's
    // first user message runs as it on the real server.
    const result = await handoff({ title: "live-test L5", prompt: "live-test L5 prompt", model: LIVE_TEST_MODEL }, observed.agent);
    expect(result.error, result.error).toBeUndefined();
    expect(result.agent).toBe(inheritFrom!.name);
    const message = await waitForUserMessage(client, result.sessionId!);
    await stopIfRealModel(result.sessionId!);
    expect(message?.agent).toBe(inheritFrom!.name);
  });

  test("L6 PROBE: session.promptAsync with an UNKNOWN agent, bypassing the plugin", async () => {
    const created = await client.session.create({ body: { title: "live-test L6 probe" }, query: { directory: FIXTURE_DIR } });
    const sessionId = created.data!.id;

    const errors: string[] = [];
    const events = await client.event.subscribe({ query: { directory: FIXTURE_DIR } });
    let listening = true;
    const pump = (async () => {
      for await (const event of events.stream) {
        const e = event as { type?: string; properties?: { sessionID?: string; error?: { data?: { message?: string } } } };
        if (e.type === "session.error" && e.properties?.sessionID === sessionId) {
          errors.push(e.properties.error?.data?.message ?? JSON.stringify(e.properties.error));
        }
        if (!listening) break;
      }
    })().catch(() => undefined);

    let thrown: unknown = null;
    let status: number | undefined;
    let syncError: unknown;
    try {
      const response = await client.session.promptAsync({
        path: { id: sessionId },
        body: { agent: UNKNOWN_AGENT, model: { providerID: "session-manager-live", modelID: "no-llm" }, parts: [{ type: "text", text: "probe" }] },
        query: { directory: FIXTURE_DIR },
      });
      status = response.response?.status;
      syncError = response.error;
    } catch (error) {
      thrown = error;
    }

    const deadline = Date.now() + 15_000;
    while (errors.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
    listening = false;
    void pump;

    const messages = await client.session.messages({ path: { id: sessionId }, query: { directory: FIXTURE_DIR } });
    const recorded = (messages.data ?? []).length;

    console.info(
      "[live][L6] PROBE FINDING promptAsync(agent=unknown): " +
        `threw=${thrown === null ? "no" : String(thrown)}, HTTP ${status}, ` +
        `sync error=${JSON.stringify(syncError)}, ` +
        `session.error events=${JSON.stringify(errors.map((m) => m.split("\n")[0].slice(0, 160)))}, ` +
        `messages recorded=${recorded}`
    );

    // Stable facts only: OpenCode rejects the agent SOMEHOW (synchronously or
    // via session.error) and never records a message running as it.
    const rejectedSync = thrown !== null || (syncError !== undefined && syncError !== null) || (status ?? 0) >= 400;
    expect(rejectedSync || errors.length > 0, "unknown agent was neither rejected nor reported").toBe(true);
    expect(recorded).toBe(0);
  });

  test("L7: the opencode CLI itself executes a DB-reading tool of THIS checkout's bundle without crashing", async () => {
    // Isolated global config: only this worktree's dist bundle loads. Without
    // it the user's npm-linked global copy (another checkout, possibly
    // unfixed) loads too and would decide the outcome. See
    // createIsolatedConfigHome in helpers/live-server.ts.
    const isolated = createIsolatedConfigHome();
    try {
      const probe = runDebugTool(FIXTURE_DIR, "build", "session_list", { limit: 1 }, isolated.env);
      console.info(
        "[live][L7] `opencode debug agent build --tool session_list` (isolated config): " +
          (probe.output !== null
            ? "OK, result envelope returned"
            : probe.crashed
              ? `CLI CRASHED (${probe.crashLine ?? "no panic line"}), exit ${probe.status}`
              : `no result envelope, exit ${probe.status}: ${probe.raw.trim().split("\n").slice(0, 3).join(" | ")}`)
      );
      expect(probe.crashed, `the CLI crashed (${probe.crashLine ?? "no panic line"}):\n${probe.raw}`).toBe(false);
      expect(probe.status, `non-zero exit:\n${probe.raw}`).toBe(0);
      expect(probe.output, `no result envelope:\n${probe.raw}`).not.toBeNull();
      const parsed = JSON.parse(probe.output!) as { sessions?: unknown };
      expect(Array.isArray(parsed.sessions), `session_list output has no sessions array: ${probe.output}`).toBe(true);
    } finally {
      await rmWithRetry(isolated.dir);
    }
  });

  /**
   * `project.sandboxes` of the project that owns `directory`, as OpenCode
   * recorded it: first from the server's own `project.current` payload (the
   * published SDK type omits the field, the payload may carry it), else from the
   * real DB, read-only. `null` = could not be determined.
   */
  async function recordedSandboxes(directory: string): Promise<string[] | null> {
    const current = await client.project.current({ query: { directory } });
    const project = current.data as unknown as { id?: string; sandboxes?: unknown } | undefined;
    if (Array.isArray(project?.sandboxes)) {
      return project.sandboxes.filter((entry): entry is string => typeof entry === "string");
    }
    const dbPath = dbPathCandidates().find((candidate) => candidate.exists)?.path;
    if (!dbPath || !project?.id) return null;
    const handle = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const row = handle.prepare("SELECT sandboxes FROM project WHERE id = ?").get(project.id) as
        | { sandboxes?: unknown }
        | undefined;
      if (typeof row?.sandboxes !== "string") return null;
      const parsed: unknown = JSON.parse(row.sandboxes);
      return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : null;
    } catch {
      return null;
    } finally {
      handle.close();
    }
  }

  test("L8: a handoff made from a LINKED git worktree creates its session in the MAIN worktree", async (context) => {
    const primary = pickAgent((a) => a.mode === "primary" && a.hidden !== true, ["build", "plan"]);
    expect(primary, "no visible primary agent on the live server").toBeDefined();

    const created = createLinkedWorktree();
    // OpenCode records and reports CANONICAL paths (symlinks resolved; `tmp/` is
    // a symlink in a worktree checkout), and is what hands a tool its
    // `ToolContext.directory`. Use that spelling for everything below.
    const linked = canonicalDirectory(created);
    const isLinked = (path: string): boolean => sameDirectory(canonicalDirectory(path), linked);
    // Every session this test creates, so the `finally` deletes exactly those.
    const createdSessions: Array<{ id: string; directory?: string }> = [];
    try {
      // OpenCode records a linked worktree in `project.sandboxes` when an
      // instance boots in it. Any request addressed at that directory does it.
      await client.session.list({ query: { directory: linked } });

      let sandboxes: string[] | null = null;
      for (let attempt = 0; attempt < 20; attempt++) {
        sandboxes = await recordedSandboxes(linked);
        if (sandboxes?.some(isLinked)) break;
        await new Promise((done) => setTimeout(done, 500));
      }
      console.info(`[live][L8] project.sandboxes after booting an instance in ${linked}: ${JSON.stringify(sandboxes)}`);
      if (!sandboxes?.some(isLinked)) {
        // Not faked: without the registration there is no linked-worktree row to
        // resolve, so there is nothing for the plugin to be tested against.
        console.info(
          "[live][L8] SKIPPED: this OpenCode did not record the linked worktree in project.sandboxes " +
            "(or the field could not be read), so the scenario cannot be set up for real."
        );
        context.skip();
        return;
      }

      const current = await client.project.current({ query: { directory: linked } });
      const projectId = current.data?.id;
      expect(projectId, "project.current returned no id for the linked worktree").toBeDefined();

      // The same handoff twice: with no projectId (resolved from the linked
      // directory through `sandboxes`) and with the project's OWN id.
      for (const variant of [{ label: "no projectId", extra: {} }, { label: "own projectId", extra: { projectId } }]) {
        const prompt = `live-test L8 prompt (${variant.label})`;
        const result = await tools.session_handoff.execute(
          { title: `live-test L8 ${variant.label}`, prompt, agent: primary!.name, model: LIVE_TEST_MODEL, ...variant.extra },
          { ...liveToolContext(callerId, primary!.name), directory: linked, worktree: linked }
        );
        const handoffResult = JSON.parse(result) as HandoffResult;
        expect(handoffResult.error, `${variant.label}: ${handoffResult.error}`).toBeUndefined();
        expect(handoffResult.sessionId).toMatch(/^ses_/);
        const sessionId = handoffResult.sessionId!;
        createdSessions.push({ id: sessionId });

        const fetched = await client.session.get({ path: { id: sessionId }, query: { directory: FIXTURE_DIR } });
        expect(fetched.error, JSON.stringify(fetched.error)).toBeUndefined();
        const directory = fetched.data?.directory;
        createdSessions[createdSessions.length - 1].directory = directory;
        console.info(`[live][L8] handoff (${variant.label}) from ${linked} created session ${sessionId} in ${directory}`);

        expect(directory, "the session has no directory").toBeDefined();
        expect(
          sameDirectory(canonicalDirectory(directory!), canonicalDirectory(FIXTURE_DIR)),
          `${variant.label}: created in ${directory}, expected the main fixture directory ${FIXTURE_DIR}`
        ).toBe(true);
        expect(isLinked(directory!), `${variant.label}: the session was created in the LINKED worktree`).toBe(false);

        // The prompt was delivered to that session, in the main worktree's instance.
        const message = await waitForUserMessage(client, sessionId);
        await stopIfRealModel(sessionId);
        expect(message, `${variant.label}: the handoff session never recorded a user message`).not.toBeNull();
        expect(message!.text).toContain(prompt);
      }
    } finally {
      for (const session of createdSessions) {
        // Only sessions this test created, in the fixture project.
        await client.session
          .delete({ path: { id: session.id }, query: { directory: session.directory ?? FIXTURE_DIR } })
          .catch(() => undefined);
      }
      // Release the server's hold on the linked directory before removing it.
      await client.instance.dispose({ query: { directory: linked } }).catch(() => undefined);
      await removeLinkedWorktree();
    }
  });
});
