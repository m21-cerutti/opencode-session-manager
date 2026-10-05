/**
 * Harness for the opt-in live suite (tests/live/, Phase A8).
 *
 * Conventions borrowed from opencode-git-worktree's live layer (its ADR 0003
 * and ADR 0008): real `opencode` processes, `OPENCODE_TEST_MODEL` as the model
 * override, a command-line marker as the ONLY thing that makes a process
 * eligible for reaping, and gitignored scratch state under `tmp/`.
 *
 * Adapted, not copied. The worktree plugin's live tests drive real LLM turns;
 * nothing here needs one:
 *
 * - `session_handoff` runs IN-PROCESS, from the built `dist/session-manager.js`,
 *   with a real SDK client pointed at a real `opencode serve`. Every SDK call
 *   the tool makes (`app.agents`, `session.messages`, `session.create`,
 *   `session.promptAsync`) therefore hits the real server, while the test
 *   picks the caller session and agent itself (`liveToolContext`) and reads
 *   the tool's result directly. (Historical: this was also forced because the
 *   opencode 1.18.31 CLI, embedded Bun 1.3.14, panicked with
 *   `NAPI FATAL ERROR` in better-sqlite3 on any DB-reading tool. Fixed by the
 *   `bun:sqlite` driver, see the ADR-0002 addendum; probe L7 and
 *   bun-driver.test.ts now assert the CLI path.)
 * - The default model is a sentinel that names no provider. OpenCode persists
 *   the user message (with its agent and model) BEFORE it resolves the model,
 *   then fails the turn with `Model not found`. So the handoff's first user
 *   message is observable at zero token cost. `OPENCODE_TEST_MODEL` swaps in a
 *   real model; the new session is then aborted as soon as its message lands.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { ToolContext } from "@opencode-ai/plugin";
import { createOpencodeClient, type OpencodeClient } from "@opencode-ai/sdk";

/** Opt-in switch. Anything but exactly "1" skips the whole live suite. */
export const LIVE = process.env.OPENCODE_LIVE === "1";

/**
 * A `provider/model` no OpenCode install provides. Handoff sessions created
 * on it record their first user message, then fail model resolution before
 * any provider is contacted: no LLM call, no cost.
 */
export const NO_LLM_MODEL = "session-manager-live/no-llm";

/** Same variable name as opencode-git-worktree's live suite. */
export const LIVE_TEST_MODEL = process.env.OPENCODE_TEST_MODEL || NO_LLM_MODEL;

export const REPO_ROOT = resolve(fileURLToPath(import.meta.url), "..", "..", "..", "..");
export const DIST_BUNDLE = join(REPO_ROOT, "dist", "session-manager.js");

/** Gitignored (`tmp/` in .gitignore). */
export const LIVE_DIR = join(REPO_ROOT, "tmp", "live");

/** The throwaway project the live server is bound to. */
export const FIXTURE_DIR = join(LIVE_DIR, "project");

/**
 * Carried on every live server's command line (as a harmless `--cors` origin)
 * and the ONLY thing `reapOrphanLiveServers` matches. A real opencode process
 * of the user's never carries it. Never widen it.
 */
export const SERVER_MARKER = "session-manager-live-test.invalid";

/** Name of the tool the fixture's probe plugin registers (see `writeContextProbePlugin`). */
export const CONTEXT_PROBE_TOOL = "live_context_probe";

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/** Strip ANSI escape sequences (CLI output is color-coded). */
export function stripAnsi(input: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI strip
  return input.replace(/\x1b\[[0-9;]*m/g, "");
}

// ---------------------------------------------------------------------------
// Preflight (global setup)
// ---------------------------------------------------------------------------

/** `opencode --version`, or null when the CLI is not on PATH. */
export function opencodeVersion(): string | null {
  const result = spawnSync("opencode", ["--version"], { encoding: "utf8", timeout: 30_000 });
  if (result.error || result.status !== 0) return null;
  return stripAnsi(result.stdout ?? "").trim() || null;
}

/** `pnpm build`, so the suite always tests the bundle of the current source. */
export function buildBundle(): void {
  // Through a shell: pnpm is a .cmd shim on Windows. A constant command
  // string, nothing interpolated.
  const result = spawnSync("pnpm build", {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 180_000,
    shell: true,
  });
  if (result.status !== 0 || !existsSync(DIST_BUNDLE)) {
    throw new Error(
      `[live] \`pnpm build\` failed, so there is no ${DIST_BUNDLE} to test.\n` +
        `${result.stdout ?? ""}\n${result.stderr ?? ""}${result.error ? `\n${String(result.error)}` : ""}`
    );
  }
}

/**
 * Kill live servers left behind by an interrupted run (Ctrl-C skips
 * `afterAll`). Matches only command lines carrying `SERVER_MARKER`.
 */
export async function reapOrphanLiveServers(): Promise<void> {
  try {
    if (process.platform === "win32") {
      const script =
        `Get-CimInstance Win32_Process -Filter "Name='opencode.exe'" | ` +
        `Where-Object { $_.CommandLine -like '*${SERVER_MARKER}*' } | ` +
        `ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
      const args = ["-NoProfile", "-NonInteractive", "-Command", script];
      const result = spawnSync("pwsh", args, { timeout: 30_000 });
      // Windows PowerShell 5.1 fallback for machines without pwsh 7+.
      if (result.error) spawnSync("powershell", args, { timeout: 30_000 });
    } else {
      spawnSync("pkill", ["-f", SERVER_MARKER], { timeout: 30_000 });
    }
  } catch {
    // Best-effort: never fail a run over the reaper.
  }
  await sleep(500);
}

// ---------------------------------------------------------------------------
// Fixture project
// ---------------------------------------------------------------------------

/**
 * Only tracked file. Fixed content plus the fixed identity and dates below
 * make the root commit - and so OpenCode's project id, which is derived from
 * it - identical on every run. One `project` row in the real DB, ever, rather
 * than one per run; and sessions left by an interrupted run land in the same
 * project, where the next run's `sweepFixtureSessions` finds them.
 */
const FIXTURE_README = "opencode-session-manager live-test fixture. Disposable; recreated per run.\n";
const FIXTURE_GIT_ENV = {
  GIT_AUTHOR_NAME: "session-manager live test",
  GIT_AUTHOR_EMAIL: "live-test@session-manager.invalid",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_NAME: "session-manager live test",
  GIT_COMMITTER_EMAIL: "live-test@session-manager.invalid",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...FIXTURE_GIT_ENV },
  });
  if (result.status !== 0) {
    throw new Error(`[live] git ${args.join(" ")} failed: ${result.stderr ?? String(result.error)}`);
  }
}

export async function rmWithRetry(target: string, attempts = 6, delayMs = 500): Promise<void> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      rmSync(target, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === attempts) {
        // A just-killed server can hold its CWD for a moment on Windows.
        console.warn(`[live] giving up on removing ${target}: ${String(error)}`);
        return;
      }
      await sleep(delayMs);
    }
  }
}

/**
 * Test-only plugin, written into the FIXTURE's `.opencode/plugins/` (never
 * this repository's `.opencode/`). Its one tool echoes the `ToolContext`
 * OpenCode builds, which is how the suite observes `context.agent` - the
 * value `session_handoff` inherits - without an LLM turn.
 */
function writeContextProbePlugin(): void {
  const dir = join(FIXTURE_DIR, ".opencode", "plugins");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "live-context-probe.js"),
    [
      "// Written by tests/live/helpers/live-server.ts. Disposable.",
      "export const LiveContextProbe = async () => ({",
      "  tool: {",
      `    ${CONTEXT_PROBE_TOOL}: {`,
      '      description: "session-manager live test: echo the ToolContext",',
      "      args: {},",
      "      async execute(_args, context) {",
      "        return JSON.stringify({ agent: context.agent, sessionID: context.sessionID });",
      "      },",
      "    },",
      "  },",
      "});",
      "",
    ].join("\n"),
    "utf8"
  );
}

/**
 * (Re)create `tmp/live/project`: a git repo with the deterministic root
 * commit, an `opencode.json` loading THIS repository's built bundle, and the
 * context probe plugin. Only README is committed, so the untracked config
 * cannot change the project id.
 */
export async function createFixtureProject(): Promise<string> {
  await rmWithRetry(FIXTURE_DIR);
  mkdirSync(FIXTURE_DIR, { recursive: true });

  git(FIXTURE_DIR, ["init", "-q", "--initial-branch=main"]);
  writeFileSync(join(FIXTURE_DIR, "README.md"), FIXTURE_README, "utf8");
  git(FIXTURE_DIR, ["add", "README.md"]);
  git(FIXTURE_DIR, [
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.autocrlf=false",
    "commit",
    "-q",
    "-m",
    "live-test fixture",
  ]);

  writeFileSync(
    join(FIXTURE_DIR, "opencode.json"),
    `${JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        // Explicit, so the server loads this checkout's bundle even without
        // the `pnpm setup:dev` global link. This works because the bundle
        // exports only `default` (tests/cli.test.ts guards that): OpenCode
        // 1.18.x calls every named export as a plugin factory. If a global
        // link to another checkout exists, that copy loads too.
        plugin: [pathToFileURL(DIST_BUNDLE).href],
      },
      null,
      2
    )}\n`,
    "utf8"
  );
  writeContextProbePlugin();
  return FIXTURE_DIR;
}

/** A linked git worktree of the fixture repo (`tmp/live/linked`, gitignored). */
export const LINKED_DIR = join(LIVE_DIR, "linked");
const LINKED_BRANCH = "live-linked";

/**
 * `git worktree add` a linked worktree of the FIXTURE repo (never of this
 * repository), on its own branch. Recreates it if an interrupted run left one.
 * Pair with `removeLinkedWorktree`.
 */
export function createLinkedWorktree(): string {
  rmSync(LINKED_DIR, { recursive: true, force: true });
  git(FIXTURE_DIR, ["worktree", "prune"]);
  git(FIXTURE_DIR, ["worktree", "add", "-q", "-B", LINKED_BRANCH, LINKED_DIR]);
  return LINKED_DIR;
}

/** `git worktree remove --force` the linked worktree, then make sure it is gone. Never throws. */
export async function removeLinkedWorktree(): Promise<void> {
  try {
    git(FIXTURE_DIR, ["worktree", "remove", "--force", LINKED_DIR]);
  } catch {
    // Already removed, or the fixture repo itself is gone: the rm below covers it.
  }
  await rmWithRetry(LINKED_DIR);
  try {
    git(FIXTURE_DIR, ["worktree", "prune"]);
  } catch {
    // Fixture repo already deleted.
  }
}

// ---------------------------------------------------------------------------
// Live server
// ---------------------------------------------------------------------------

export interface LiveServer {
  url: string;
  client: OpencodeClient;
  stop(): Promise<void>;
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  try {
    if (process.platform === "win32") {
      // The pid is the scoop shim; /T reaches the real opencode.exe under it.
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill("SIGKILL");
    }
  } catch {
    // Already gone.
  }
}

/**
 * `opencode serve` bound to `cwd` on a free local port.
 *
 * The server gets its OWN random basic-auth password (never the one a parent
 * Desktop exported as OPENCODE_SERVER_PASSWORD), and a config overlay that
 * points `small_model` at the sentinel so title generation cannot spend
 * tokens either.
 */
export async function startLiveServer(cwd: string, timeoutMs = 60_000): Promise<LiveServer> {
  const password = randomUUID();
  const child = spawn(
    "opencode",
    ["serve", "--hostname=127.0.0.1", "--port=0", `--cors=http://${SERVER_MARKER}`],
    {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        OPENCODE_SERVER_USERNAME: "opencode",
        OPENCODE_SERVER_PASSWORD: password,
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ small_model: NO_LLM_MODEL }),
      },
    }
  );

  let output = "";
  const url = await new Promise<string>((done, fail) => {
    const timer = setTimeout(() => {
      killTree(child);
      fail(new Error(`[live] opencode serve did not start within ${timeoutMs}ms:\n${output}`));
    }, timeoutMs);
    const onData = (chunk: Buffer): void => {
      output += chunk.toString();
      const match = output.match(/opencode server listening on (https?:\/\/\S+)/);
      if (match) {
        clearTimeout(timer);
        done(match[1]);
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      fail(error);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      fail(new Error(`[live] opencode serve exited (${code}) before listening:\n${output}`));
    });
  });

  const client = createOpencodeClient({
    baseUrl: url,
    directory: cwd,
    headers: { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` },
  });

  return {
    url,
    client,
    async stop() {
      killTree(child);
      const deadline = Date.now() + 15_000;
      while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
        await sleep(250);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Session helpers
// ---------------------------------------------------------------------------

/**
 * `path` with symlinks resolved (a junction/symlinked `tmp/` is routine in a
 * worktree checkout), or just `resolve(path)` when it does not exist (a stale
 * `project.sandboxes` entry). OpenCode records and reports canonical paths.
 */
export function canonicalDirectory(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

export function sameDirectory(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const r = resolve(p);
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

/** Sessions of the fixture project, as the server lists them. */
export async function listFixtureSessions(client: OpencodeClient): Promise<Array<{ id: string; directory: string }>> {
  const response = await client.session.list({ query: { directory: FIXTURE_DIR } });
  if (response.error !== undefined || !Array.isArray(response.data)) {
    throw new Error(`[live] session.list failed: ${JSON.stringify(response.error)}`);
  }
  return response.data.map((s) => ({ id: s.id, directory: s.directory }));
}

/**
 * Delete every session of the fixture project. Safe by construction: the
 * project is this suite's own (deterministic root commit, dedicated folder),
 * and each session's directory is re-checked against FIXTURE_DIR anyway.
 * Returns the ids it deleted.
 */
export async function sweepFixtureSessions(client: OpencodeClient): Promise<string[]> {
  const deleted: string[] = [];
  for (const session of await listFixtureSessions(client)) {
    // OpenCode reports CANONICAL directories; `tmp/` is a symlink in a worktree checkout.
    if (!sameDirectory(canonicalDirectory(session.directory), canonicalDirectory(FIXTURE_DIR))) continue;
    await client.session.abort({ path: { id: session.id }, query: { directory: FIXTURE_DIR } }).catch(() => undefined);
    const result = await client.session.delete({ path: { id: session.id }, query: { directory: FIXTURE_DIR } });
    if (result.error === undefined) deleted.push(session.id);
  }
  return deleted;
}

export interface ObservedMessage {
  role: string;
  agent?: string;
  model?: { providerID: string; modelID: string };
  text: string;
}

/**
 * Poll until the session has a user message WITH its text part (or the budget
 * runs out). The message info is persisted before its parts, so a poll can
 * observe the info alone.
 */
export async function waitForUserMessage(
  client: OpencodeClient,
  sessionId: string,
  timeoutMs = 30_000
): Promise<ObservedMessage | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const response = await client.session.messages({ path: { id: sessionId }, query: { directory: FIXTURE_DIR } });
    const user = (response.data ?? []).find((m) => m.info.role === "user");
    const text = (user?.parts ?? [])
      .map((p) => (p.type === "text" ? p.text : ""))
      .filter(Boolean)
      .join("\n");
    if (user && text !== "") {
      const info = user.info as { role: string; agent?: string; model?: { providerID: string; modelID: string } };
      return { role: info.role, agent: info.agent, model: info.model, text };
    }
    if (Date.now() >= deadline) return null;
    await sleep(500);
  }
}

// ---------------------------------------------------------------------------
// Plugin under test
// ---------------------------------------------------------------------------

export interface LiveTool {
  execute(args: Record<string, unknown>, context: ToolContext): Promise<string>;
}

/** Boot the BUILT bundle with a real SDK client, and return its tools. */
export async function loadBuiltPlugin(client: OpencodeClient, directory: string): Promise<Record<string, LiveTool>> {
  const mod = (await import(pathToFileURL(DIST_BUNDLE).href)) as {
    default: (input: unknown) => Promise<{ tool?: Record<string, LiveTool> }>;
  };
  const hooks = await mod.default({ client, directory, worktree: directory });
  if (!hooks.tool) throw new Error(`[live] ${DIST_BUNDLE} registered no tools`);
  return hooks.tool;
}

/** The `ToolContext` OpenCode would hand a tool called from `sessionID` running `agent`. */
export function liveToolContext(sessionID: string, agent: string): ToolContext {
  return {
    sessionID,
    messageID: "msg_live_test",
    agent,
    directory: FIXTURE_DIR,
    worktree: FIXTURE_DIR,
    abort: new AbortController().signal,
    metadata: () => undefined,
    ask: async () => undefined,
  };
}

// ---------------------------------------------------------------------------
// `opencode debug agent <agent> --tool <tool>`: a tool call with no LLM turn
// ---------------------------------------------------------------------------

export interface DebugToolResult {
  status: number | null;
  /** The tool's return string, unwrapped from the CLI's JSON envelope. */
  output: string | null;
  /** The CLI printed Bun's crash banner. */
  crashed: boolean;
  /** First crash line (`panic(...)`), for reporting. */
  crashLine: string | null;
  raw: string;
}

/**
 * Where `createIsolatedConfigHome` puts its throwaway config home.
 * Gitignored (under `tmp/`).
 */
export const ISOLATED_CONFIG_HOME = join(LIVE_DIR, "isolated-config");

/**
 * An EMPTY global OpenCode config, so the fixture project's own
 * `opencode.json` (see `createFixtureProject`) is the only source of plugins:
 * THIS checkout's built bundle, referenced directly. Returns env overrides to
 * hand to `runDebugTool`.
 *
 * Why: the user's real global config (`~/.config/opencode/plugins/`) usually
 * holds an npm-linked copy of this plugin pointing at ANOTHER checkout (the
 * main one, possibly unfixed). It loads in every CLI run, so a plain CLI run
 * cannot tell whether THIS checkout's code works. OpenCode resolves its
 * global config dir from `XDG_CONFIG_HOME` on every OS (verified with
 * `opencode debug paths`), so pointing that at an empty dir excludes it.
 *
 * Loading the bundle directly works because it exports only `default` (a
 * named export would be called as a plugin factory by OpenCode 1.18.x and
 * throw). No `export { default }` wrapper is needed here any more.
 *
 * Data dir (DB, auth) is untouched: only `XDG_CONFIG_HOME` is overridden.
 */
export function createIsolatedConfigHome(): { env: NodeJS.ProcessEnv; dir: string } {
  rmSync(ISOLATED_CONFIG_HOME, { recursive: true, force: true });
  mkdirSync(join(ISOLATED_CONFIG_HOME, "opencode"), { recursive: true });
  return { env: { XDG_CONFIG_HOME: ISOLATED_CONFIG_HOME }, dir: ISOLATED_CONFIG_HOME };
}

/**
 * Same invocation opencode-git-worktree's `runDebugTool` uses. Tolerates the
 * Bun crash banner the CLI sometimes appends after a complete envelope.
 * `env` entries are layered over `process.env` (see `createIsolatedConfigHome`).
 */
export function runDebugTool(
  cwd: string,
  agent: string,
  tool: string,
  params: Record<string, unknown>,
  env: NodeJS.ProcessEnv = {}
): DebugToolResult {
  const result = spawnSync("opencode", ["debug", "agent", agent, "--tool", tool, "--params", JSON.stringify(params)], {
    cwd,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, ...env },
  });
  const raw = stripAnsi(`${result.stdout ?? ""}\n${result.stderr ?? ""}`);
  const stdout = stripAnsi(result.stdout ?? "");

  let output: string | null = null;
  const candidates = [stdout];
  const banner = stdout.search(/\n?={5,}/);
  if (banner > 0) candidates.push(stdout.slice(0, banner));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as { result?: { output?: unknown } };
      if (typeof parsed?.result?.output === "string") {
        output = parsed.result.output;
        break;
      }
    } catch {
      // Not a complete envelope; try the next candidate.
    }
  }

  const crashed = /Bun has crashed|panic\(/.test(raw);
  const crashLine = raw.split(/\r?\n/).find((line) => line.startsWith("panic(")) ?? null;
  return { status: result.status, output, crashed, crashLine, raw };
}
