/**
 * `session_export` writing to disk (Phase 5a).
 *
 * The rendered document is still returned in `content`; since 5a the tool also
 * writes it to `resolveExportDirectory(loadSettings(projectDir), projectDir)`
 * and returns the absolute `path`.
 *
 * Every fixture here lives in a temp directory (`createFixture` mkdtemps one,
 * and the seeded foreign worktrees in `fixture.ts` are temp directories too),
 * so no test may ever write inside this repository. The two suites that need a
 * custom `export.directory` mkdtemp their own target and remove it in
 * `afterAll`.
 *
 * Each `describe` owns its fixture: the injected fixture DB is module-level in
 * the runtime, so only one fixture may be alive at a time (same convention as
 * project-scope.test.ts). The export target itself comes from the CALL's
 * `ToolContext.directory` — `toolContext(fixture)` — not from plugin boot.
 */

import Database from "better-sqlite3";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  createFixture,
  PROJECT_PATHS,
  PROJECTS,
  SESSIONS,
  TITLES,
  toolContext,
  type Fixture,
} from "./fixture";

/** `session_export`'s zod defaults are applied by OpenCode, not by execute(). */
async function exportSession(
  fixture: Fixture,
  args: Record<string, unknown>
): Promise<Record<string, any>> {
  return JSON.parse(
    await fixture.tools.session_export.execute(
      { format: "markdown", includeMetadata: true, ...args },
      toolContext(fixture)
    )
  );
}

/**
 * Add a session row to the fixture DB through a second connection — the
 * injected handle reads the same file, so the plugin sees it immediately.
 * Used for session ids the seeded fixture deliberately does not contain
 * (path-traversal payloads).
 */
function seedSession(dbPath: string, id: string, projectId: string | null): void {
  const handle = new Database(dbPath);
  try {
    handle
      .prepare(
        `INSERT INTO session (id, parent_id, project_id, workspace_id, title,
                              time_created, time_updated, time_archived, cost,
                              tokens_input, tokens_output, tokens_reasoning,
                              tokens_cache_read, tokens_cache_write)
         VALUES (?, NULL, ?, NULL, ?, 0, 0, NULL, 0, 0, 0, 0, 0, 0)`
      )
      .run(id, projectId, `Seeded ${id}`);
  } finally {
    handle.close();
  }
}

/** `<project>/.opencode/exports` — the default target. */
function defaultExportDir(projectDirectory: string): string {
  return join(projectDirectory, ".opencode", "exports");
}

// ---------------------------------------------------------------------------
// Default export directory
// ---------------------------------------------------------------------------

describe("session_export writes to the default directory", () => {
  let fixture: Fixture;
  let exportDir: string;

  beforeAll(async () => {
    fixture = await createFixture();
    exportDir = defaultExportDir(fixture.directory);
  });

  afterAll(() => {
    fixture.cleanup();
  });

  it("returns an absolute path inside the project's .opencode/exports", async () => {
    const output = await exportSession(fixture, { sessionId: SESSIONS.alpha });

    expect(output.success).toBe(true);
    expect(isAbsolute(output.path)).toBe(true);
    expect(dirname(output.path)).toBe(exportDir);
    expect(existsSync(output.path)).toBe(true);
  });

  it("writes exactly the bytes it returns in `content` (markdown)", async () => {
    const output = await exportSession(fixture, { sessionId: SESSIONS.alpha });

    const onDisk = readFileSync(output.path, "utf8");
    expect(onDisk).toBe(output.content);
    expect(onDisk).toContain(`# ${TITLES.alpha}`);
    expect(output.path.endsWith(".md")).toBe(true);
  });

  it("writes parseable JSON with a .json extension", async () => {
    const output = await exportSession(fixture, {
      sessionId: SESSIONS.alpha,
      format: "json",
    });

    expect(output.path.endsWith(".json")).toBe(true);
    const onDisk = readFileSync(output.path, "utf8");
    expect(onDisk).toBe(output.content);
    const parsed = JSON.parse(onDisk);
    expect(parsed.metadata.id).toBe(SESSIONS.alpha);
    expect(parsed.messages).toHaveLength(2);
  });

  it("defaults to markdown on disk AND in the response when format is omitted", async () => {
    // Raw args: no `format` key, exactly as the host sends it (0.4.0 Defect B).
    const output = JSON.parse(
      await fixture.tools.session_export.execute(
        { sessionId: SESSIONS.alpha },
        toolContext(fixture)
      )
    );

    expect(output.format).toBe("markdown");
    expect(output.path.endsWith(".md")).toBe(true);
    expect(readFileSync(output.path, "utf8")).toContain(`# ${TITLES.alpha}`);
  });

  it("names the file <sessionId>-<YYYYMMDDTHHmmssZ>.<ext>", async () => {
    const output = await exportSession(fixture, { sessionId: SESSIONS.alpha });

    // The optional `-<n>` tail is the collision suffix (see the next test).
    expect(basename(output.path)).toMatch(
      new RegExp(`^${SESSIONS.alpha}-\\d{8}T\\d{6}Z(-\\d+)?\\.md$`)
    );
  });

  it("never clobbers an earlier export of the same session", async () => {
    // Three exports back to back necessarily share a wall-clock second, which
    // is all the resolution the timestamp has.
    const paths: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const output = await exportSession(fixture, { sessionId: SESSIONS.beta });
      expect(output.success).toBe(true);
      paths.push(output.path);
      expect(readFileSync(output.path, "utf8")).toBe(output.content);
    }

    expect(new Set(paths).size).toBe(3);
    for (const path of paths) {
      expect(existsSync(path)).toBe(true);
    }
  });

  it("returns success:false and writes nothing for an unknown session", async () => {
    const before = readdirSync(exportDir);

    const output = await exportSession(fixture, { sessionId: "ses_does_not_exist" });

    expect(output.success).toBe(false);
    expect(output.path).toBeUndefined();
    expect(readdirSync(exportDir)).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// Path traversal: a hostile sessionId must not escape the export directory
// ---------------------------------------------------------------------------

describe("session_export sanitizes the sessionId (path traversal guard)", () => {
  let fixture: Fixture;
  let exportDir: string;

  /** Session ids that would escape `exportDir` if pasted into a path as-is. */
  const HOSTILE_IDS = [
    "../../escape",
    "..\\..\\escape",
    "..",
    "ses/../../../evil",
    "C:evil",
    "sub/dir/file",
  ];

  beforeAll(async () => {
    fixture = await createFixture();
    exportDir = defaultExportDir(fixture.directory);
    for (const id of HOSTILE_IDS) {
      seedSession(fixture.dbPath, id, PROJECTS.main);
    }
  });

  afterAll(() => {
    fixture.cleanup();
  });

  it.each(HOSTILE_IDS)("keeps the written file inside the export directory: %s", async (id) => {
    const output = await exportSession(fixture, { sessionId: id });

    expect(output.success).toBe(true);

    // The decisive assertion: the resolved path is a child of the resolved
    // export directory, so no `..` segment and no separator survived.
    const resolvedPath = resolve(output.path);
    expect(resolvedPath.startsWith(resolve(exportDir) + sep)).toBe(true);
    expect(dirname(resolvedPath)).toBe(resolve(exportDir));

    const name = basename(output.path);
    expect(name).not.toContain("/");
    expect(name).not.toContain("\\");
    expect(name).not.toContain(":");

    expect(existsSync(output.path)).toBe(true);
    expect(readdirSync(exportDir)).toContain(name);
  });

  it("leaves nothing outside the export directory", async () => {
    // Everything the suite wrote lives in `.opencode/exports`; the project
    // directory itself only ever gains `.opencode`, `home` and the fixture DB.
    const strays = readdirSync(fixture.directory).filter(
      (entry) => entry !== "home" && entry !== ".opencode" && !entry.startsWith("fixture.db")
    );
    expect(strays).toEqual([]);
    expect(existsSync(join(fixture.directory, "escape"))).toBe(false);
    expect(existsSync(join(fixture.directory, "sub"))).toBe(false);
    expect(existsSync(join(fixture.directory, ".opencode", "escape"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// export.directory — relative, created recursively
// ---------------------------------------------------------------------------

describe("session_export honours a relative export.directory", () => {
  let fixture: Fixture;
  let exportDir: string;

  beforeAll(async () => {
    fixture = await createFixture({
      settings: { export: { directory: "deep/nested/exports" } },
    });
    exportDir = join(fixture.directory, "deep", "nested", "exports");
  });

  afterAll(() => {
    fixture.cleanup();
  });

  it("does not create the directory before the first export", () => {
    expect(existsSync(join(fixture.directory, "deep"))).toBe(false);
  });

  it("creates the directory recursively and writes into it", async () => {
    const output = await exportSession(fixture, { sessionId: SESSIONS.alpha });

    expect(output.success).toBe(true);
    expect(dirname(output.path)).toBe(exportDir);
    expect(existsSync(exportDir)).toBe(true);
    expect(readFileSync(output.path, "utf8")).toBe(output.content);
    // Resolved against the project directory, not the process cwd.
    expect(output.path.startsWith(fixture.directory + sep)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// export.directory — absolute
// ---------------------------------------------------------------------------

describe("session_export honours an absolute export.directory", () => {
  let fixture: Fixture;
  let absoluteDir: string;

  beforeAll(async () => {
    absoluteDir = join(
      mkdtempSync(join(tmpdir(), "session-manager-absexport-")),
      "exports"
    );
    fixture = await createFixture({ settings: { export: { directory: absoluteDir } } });
  });

  afterAll(() => {
    fixture.cleanup();
    rmSync(dirname(absoluteDir), { recursive: true, force: true });
  });

  it("writes to the absolute path verbatim, outside the project directory", async () => {
    const output = await exportSession(fixture, { sessionId: SESSIONS.alpha });

    expect(output.success).toBe(true);
    expect(dirname(output.path)).toBe(absoluteDir);
    expect(output.path.startsWith(fixture.directory)).toBe(false);
    expect(readFileSync(output.path, "utf8")).toBe(output.content);
    expect(existsSync(defaultExportDir(fixture.directory))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Cross-project: the file lands under the TARGET project
// ---------------------------------------------------------------------------

describe("session_export writes under the target project when crossing projects", () => {
  let fixture: Fixture;

  beforeAll(async () => {
    fixture = await createFixture({
      registerProject: true,
      settings: {
        crossProject: { enabled: true, tools: { session_export: true } },
      },
    });
  });

  afterAll(() => {
    fixture.cleanup();
  });

  it("writes into the current project without projectId", async () => {
    const output = await exportSession(fixture, { sessionId: SESSIONS.alpha });

    expect(output.success).toBe(true);
    expect(dirname(output.path)).toBe(defaultExportDir(fixture.directory));
  });

  it("writes into the foreign project's worktree with an allowed projectId", async () => {
    const output = await exportSession(fixture, {
      sessionId: SESSIONS.gamma,
      format: "json",
      projectId: PROJECTS.other,
    });

    expect(output.success).toBe(true);
    expect(dirname(output.path)).toBe(defaultExportDir(PROJECT_PATHS.other));
    expect(output.path.startsWith(fixture.directory)).toBe(false);
    expect(readFileSync(output.path, "utf8")).toBe(output.content);
    expect(readdirSync(defaultExportDir(fixture.directory))).not.toContain(
      basename(output.path)
    );
  });
});

// ---------------------------------------------------------------------------
// Scope gating (Phase 3a) still runs BEFORE anything is written
// ---------------------------------------------------------------------------

describe("session_export refuses a foreign session by default", () => {
  let fixture: Fixture;

  beforeAll(async () => {
    fixture = await createFixture({ registerProject: true });
  });

  afterAll(() => {
    fixture.cleanup();
  });

  it("refuses the session and creates no export directory at all", async () => {
    const output = await exportSession(fixture, { sessionId: SESSIONS.gamma });

    expect(output.success).toBe(false);
    expect(output.error).toContain(`Session ${SESSIONS.gamma} belongs to project`);
    expect(output.path).toBeUndefined();
    expect(existsSync(defaultExportDir(fixture.directory))).toBe(false);
    expect(existsSync(defaultExportDir(PROJECT_PATHS.other))).toBe(false);
  });

  it("still writes a session of the current project", async () => {
    const output = await exportSession(fixture, { sessionId: SESSIONS.alpha });

    expect(output.success).toBe(true);
    expect(existsSync(output.path)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Write failure
// ---------------------------------------------------------------------------

describe("session_export reports a write failure", () => {
  let fixture: Fixture;
  let blockerRoot: string;
  let blockedDir: string;

  beforeAll(async () => {
    // An export directory whose parent is a FILE: mkdir -p cannot create it on
    // any platform (ENOTDIR).
    blockerRoot = mkdtempSync(join(tmpdir(), "session-manager-blocked-"));
    const blockerFile = join(blockerRoot, "blocker");
    writeFileSync(blockerFile, "not a directory", "utf8");
    blockedDir = join(blockerFile, "exports");

    fixture = await createFixture({ settings: { export: { directory: blockedDir } } });
  });

  afterAll(() => {
    fixture.cleanup();
    rmSync(blockerRoot, { recursive: true, force: true });
  });

  it("returns success:false naming the path, and leaves no partial file", async () => {
    const output = await exportSession(fixture, { sessionId: SESSIONS.alpha });

    expect(output.success).toBe(false);
    expect(output.error).toContain(blockedDir);
    expect(output.path).toBeUndefined();
    expect(output.content).toBeUndefined();

    expect(existsSync(blockedDir)).toBe(false);
    expect(readdirSync(blockerRoot)).toEqual(["blocker"]);
    expect(readFileSync(join(blockerRoot, "blocker"), "utf8")).toBe("not a directory");
    expect(existsSync(defaultExportDir(fixture.directory))).toBe(false);
  });
});
