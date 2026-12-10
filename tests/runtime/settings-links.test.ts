/**
 * `assertNoLinksBelow` (src/runtime/settings.ts): the write-time guard of the
 * `session_export` sink. Every EXISTING component below the trusted root must
 * be a real directory (lstat, never followed); a symlink or junction
 * (dangling included) or a file is refused; a missing component is fine
 * unless `mustExist`; any lstat error other than ENOENT fails closed.
 *
 * `node:fs` is partially mocked so one test can inject an EACCES from
 * `lstatSync`; every other call goes to the real implementation.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CAN_CREATE_JUNCTION, CAN_CREATE_SYMLINK } from "../link-support";

const lstatFailure = vi.hoisted(() => ({ path: null as string | null }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const lstatSync = ((path: Parameters<typeof actual.lstatSync>[0], ...rest: unknown[]) => {
    if (lstatFailure.path !== null && String(path) === lstatFailure.path) {
      const error = new Error(`EACCES: permission denied, lstat '${String(path)}'`) as NodeJS.ErrnoException;
      error.code = "EACCES";
      throw error;
    }
    return (actual.lstatSync as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof actual.lstatSync;
  return { ...actual, lstatSync, default: { ...actual, lstatSync } };
});

import { assertNoLinksBelow } from "../../src/runtime/settings";

describe("assertNoLinksBelow", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  /** `symlinkSync`. The tests using it are `it.skipIf` on the matching link-privilege probe. */
  function link(target: string, path: string, type: "junction" | "file" | "dir"): void {
    symlinkSync(target, path, type);
  }

  afterEach(() => {
    lstatFailure.path = null;
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts real nested directories", () => {
    const root = makeTempDir("sm-links-root-");
    mkdirSync(join(root, "a", "b"), { recursive: true });

    expect(() => assertNoLinksBelow(root, join(root, "a", "b"))).not.toThrow();
    expect(() => assertNoLinksBelow(root, join(root, "a", "b"), true)).not.toThrow();
  });

  it("accepts the root itself", () => {
    const root = makeTempDir("sm-links-root-");

    expect(() => assertNoLinksBelow(root, root, true)).not.toThrow();
  });

  it("accepts components that do not exist yet", () => {
    const root = makeTempDir("sm-links-root-");
    mkdirSync(join(root, "a"));

    expect(() => assertNoLinksBelow(root, join(root, "a", "missing", "deeper"))).not.toThrow();
  });

  it("refuses a missing component when mustExist (after mkdir)", () => {
    const root = makeTempDir("sm-links-root-");

    expect(() => assertNoLinksBelow(root, join(root, "missing"), true)).toThrow("cannot inspect");
  });

  it("refuses a file component", () => {
    const root = makeTempDir("sm-links-root-");
    writeFileSync(join(root, "file"), "x", "utf8");

    expect(() => assertNoLinksBelow(root, join(root, "file", "exports"))).toThrow("is not a directory");
    expect(() => assertNoLinksBelow(root, join(root, "file"))).toThrow("is not a directory");
  });

  it.skipIf(!CAN_CREATE_JUNCTION)("refuses a junction to a folder outside the root", () => {
    const outside = makeTempDir("sm-links-outside-");
    const root = makeTempDir("sm-links-root-");
    link(outside, join(root, "link"), "junction");

    expect(() => assertNoLinksBelow(root, join(root, "link", "exports"))).toThrow("symlink/junction");
    expect(() => assertNoLinksBelow(root, join(root, "link"))).toThrow("symlink/junction");
  });

  it.skipIf(!CAN_CREATE_JUNCTION)("refuses a junction even when it stays inside the root", () => {
    const root = makeTempDir("sm-links-root-");
    mkdirSync(join(root, "real"));
    link(join(root, "real"), join(root, "link"), "junction");

    expect(() => assertNoLinksBelow(root, join(root, "link", "x"))).toThrow("symlink/junction");
  });

  it.skipIf(!CAN_CREATE_JUNCTION)("refuses a dangling junction", () => {
    const missing = join(makeTempDir("sm-links-outside-"), "missing");
    const root = makeTempDir("sm-links-root-");
    link(missing, join(root, "dangling"), "junction");

    expect(() => assertNoLinksBelow(root, join(root, "dangling", "exports"))).toThrow("symlink/junction");
  });

  it.skipIf(!CAN_CREATE_JUNCTION)("refuses a deeper junction below real directories", () => {
    const outside = makeTempDir("sm-links-outside-");
    const root = makeTempDir("sm-links-root-");
    mkdirSync(join(root, ".opencode"));
    link(outside, join(root, ".opencode", "exports"), "junction");

    expect(() => assertNoLinksBelow(root, join(root, ".opencode", "exports"))).toThrow("symlink/junction");
  });

  it.skipIf(!CAN_CREATE_SYMLINK)("refuses a directory symlink (needs link privilege on Windows)", () => {
    const outside = makeTempDir("sm-links-outside-");
    const root = makeTempDir("sm-links-root-");
    link(outside, join(root, "dirlink"), "dir");

    expect(() => assertNoLinksBelow(root, join(root, "dirlink", "x"))).toThrow("symlink/junction");
  });

  it.skipIf(!CAN_CREATE_SYMLINK)("refuses a file symlink component (needs link privilege on Windows)", () => {
    const outside = makeTempDir("sm-links-outside-");
    writeFileSync(join(outside, "target"), "x", "utf8");
    const root = makeTempDir("sm-links-root-");
    link(join(outside, "target"), join(root, "filelink"), "file");

    expect(() => assertNoLinksBelow(root, join(root, "filelink"))).toThrow("symlink/junction");
  });

  it.skipIf(!CAN_CREATE_JUNCTION)("trusts a root that is itself reached through a link (root is canonicalised)", () => {
    const realRoot = makeTempDir("sm-links-realroot-");
    const holder = makeTempDir("sm-links-holder-");
    const linkedRoot = join(holder, "root");
    link(realRoot, linkedRoot, "junction");
    mkdirSync(join(realRoot, "exports"));

    expect(() => assertNoLinksBelow(linkedRoot, join(linkedRoot, "exports"), true)).not.toThrow();
  });

  it("fails closed on an lstat error other than ENOENT", () => {
    const root = makeTempDir("sm-links-root-");
    mkdirSync(join(root, "a"));
    lstatFailure.path = join(root, "a");

    expect(() => assertNoLinksBelow(root, join(root, "a", "b"))).toThrow("EACCES");
  });

  it("refuses a target outside the root or with a reserved name, without I/O on it", () => {
    const root = makeTempDir("sm-links-root-");

    expect(() => assertNoLinksBelow(root, join(root, "..", "escape"))).toThrow("is not inside");
    expect(() => assertNoLinksBelow(root, join(root, "con .log"))).toThrow("is not inside");
    expect(() => assertNoLinksBelow(root, "\\\\attacker.invalid\\share")).toThrow("is not inside");
  });
});
