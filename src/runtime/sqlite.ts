/**
 * SQLite driver adapter (N1).
 *
 * Per ADR-0002 / TODO.md D3: open OpenCode's database READ-ONLY using
 * `better-sqlite3`, falling back to the built-in `node:sqlite` module when the
 * native binding cannot be loaded (typically an Electron ABI mismatch on the
 * Desktop runtime). Under Bun (the CLI) `bun:sqlite` is used instead and
 * `better-sqlite3` is skipped, because Bun 1.3.x crashes natively in it.
 *
 * The drivers expose compatible `prepare().get()/.all()` surfaces, so the
 * rest of the runtime only ever sees the `SqlDatabase` interface below.
 *
 * This module NEVER opens the database for writing. OpenCode's schema is
 * read-only from the plugin's point of view; mutations go through the CLI/SDK.
 */

import { createRequire } from "node:module";

import { logDebug, logError, logWarn } from "./logger";

export type SqliteDriver = "better-sqlite3" | "node:sqlite" | "bun:sqlite";

export interface SqlStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface SqlDatabase {
  readonly driver: SqliteDriver;
  readonly path: string;
  prepare(sql: string): SqlStatement;
  close(): void;
}

export interface DriverDiagnostics {
  /** Driver actually used by the most recent successful open. */
  driver: SqliteDriver | null;
  /** Why `better-sqlite3` was skipped, when the fallback was taken. */
  nativeError: string | null;
}

const diagnostics: DriverDiagnostics = { driver: null, nativeError: null };

export function getDriverDiagnostics(): DriverDiagnostics {
  return { ...diagnostics };
}

/** Reset diagnostics. Exposed for tests. */
export function resetDriverDiagnostics(): void {
  diagnostics.driver = null;
  diagnostics.nativeError = null;
}

const require = createRequire(import.meta.url);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Minimal shape of the `better-sqlite3` default export we rely on.
 * Typed structurally so the package stays an optional runtime dependency.
 */
interface BetterSqliteCtor {
  new (
    path: string,
    options: { readonly: boolean; fileMustExist: boolean }
  ): {
    prepare(sql: string): SqlStatement;
    close(): void;
  };
}

function openBetterSqlite(path: string): SqlDatabase {
  const mod = require("better-sqlite3") as BetterSqliteCtor | { default: BetterSqliteCtor };
  const Ctor = (typeof mod === "function" ? mod : mod.default) as BetterSqliteCtor;
  const handle = new Ctor(path, { readonly: true, fileMustExist: true });

  return {
    driver: "better-sqlite3",
    path,
    prepare: (sql: string) => handle.prepare(sql),
    close: () => handle.close(),
  };
}

/**
 * Minimal shape of `node:sqlite`'s `DatabaseSync`.
 * Available from Node 22.5 (the package's engine floor).
 */
interface NodeSqliteModule {
  DatabaseSync: new (
    path: string,
    options: { readOnly: boolean }
  ) => {
    prepare(sql: string): SqlStatement;
    close(): void;
  };
}

function openNodeSqlite(path: string): SqlDatabase {
  const { DatabaseSync } = require("node:sqlite") as NodeSqliteModule;
  const handle = new DatabaseSync(path, { readOnly: true });

  return {
    driver: "node:sqlite",
    path,
    prepare: (sql: string) => handle.prepare(sql),
    close: () => handle.close(),
  };
}

/**
 * Minimal shape of `bun:sqlite`'s `Database`.
 *
 * `get()` returns `null` for "no row" (better-sqlite3 returns `undefined`), so
 * it is normalised below. There is no `fileMustExist` option; a missing file
 * throws on its own in read-only mode.
 */
interface BunSqliteModule {
  Database: new (
    path: string,
    options: { readonly: boolean }
  ) => {
    prepare(sql: string): SqlStatement;
    close(): void;
  };
}

function openBunSqlite(path: string): SqlDatabase {
  const { Database } = require("bun:sqlite") as BunSqliteModule;
  const handle = new Database(path, { readonly: true });

  return {
    driver: "bun:sqlite",
    path,
    prepare: (sql: string) => {
      const statement = handle.prepare(sql);
      return {
        get: (...params: unknown[]) => statement.get(...params) ?? undefined,
        all: (...params: unknown[]) => statement.all(...params),
      };
    },
    close: () => handle.close(),
  };
}

/**
 * True under the Bun runtime (the OpenCode CLI). `process.versions.bun` is a
 * plain property read and never throws, unlike probing for the `Bun` global.
 */
function isBunRuntime(): boolean {
  return typeof process.versions.bun === "string";
}

/**
 * Open `path` read-only, preferring the runtime's own driver.
 *
 * - Bun (CLI): `bun:sqlite` first. `better-sqlite3` is NEVER loaded here:
 *   Bun 1.3.x aborts the whole process natively (not a catchable exception)
 *   inside its constructor, so a try/catch fallback could never fire.
 * - Node / Electron (Desktop): `better-sqlite3` first.
 * - Last resort in both: `node:sqlite`.
 *
 * Only a *driver load* failure triggers the fallback. A genuine database error
 * (missing file, corruption) is rethrown by the last driver, and both messages
 * are reported.
 */
export function openReadOnly(path: string): SqlDatabase {
  const primaryName: SqliteDriver = isBunRuntime() ? "bun:sqlite" : "better-sqlite3";
  const openPrimary = isBunRuntime() ? openBunSqlite : openBetterSqlite;
  let nativeError: string | null = null;

  try {
    const db = openPrimary(path);
    diagnostics.driver = db.driver;
    diagnostics.nativeError = null;
    logDebug("opened database read-only", { driver: db.driver, path });
    return db;
  } catch (error) {
    nativeError = errorMessage(error);
  }

  try {
    const db = openNodeSqlite(path);
    diagnostics.driver = db.driver;
    diagnostics.nativeError = nativeError;
    logWarn(`${primaryName} unavailable, using node:sqlite fallback`, {
      path,
      nativeError,
    });
    return db;
  } catch (error) {
    logError("no sqlite driver could open the database", {
      path,
      nativeError,
      fallbackError: errorMessage(error),
    });
    throw new Error(
      `Unable to open ${path} read-only. ` +
        `${primaryName} failed: ${nativeError}. ` +
        `node:sqlite failed: ${errorMessage(error)}.`
    );
  }
}
