/**
 * Probes for symlink/junction privilege, evaluated once at import time.
 *
 * Tests that need a link use `it.skipIf(!CAN_CREATE_JUNCTION)` (junctions) or
 * `it.skipIf(!CAN_CREATE_SYMLINK)` (directory and file symlinks, which need
 * a privilege on Windows that junctions do not) so a host without the
 * privilege reports an explicit SKIP instead of a test that silently returns
 * (and so counts as passed). Any failure other than EPERM is a real error and
 * is rethrown.
 */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type LinkKind = "junction" | "dir" | "file";

function probe(kinds: LinkKind[]): boolean {
  const dir = mkdtempSync(join(tmpdir(), "sm-link-probe-"));
  try {
    const target = join(dir, "target");
    const targetFile = join(dir, "target.txt");
    mkdirSync(target);
    writeFileSync(targetFile, "x", "utf8");
    for (const kind of kinds) {
      symlinkSync(kind === "file" ? targetFile : target, join(dir, `link-${kind}`), kind);
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") {
      return false;
    }
    throw error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** `true` when this process may create junctions (no EPERM). */
export const CAN_CREATE_JUNCTION: boolean = probe(["junction"]);

/** `true` when this process may create directory AND file symlinks (no EPERM). */
export const CAN_CREATE_SYMLINK: boolean = probe(["dir", "file"]);
