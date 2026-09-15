/**
 * Config driver: OpenCode database path detection (Windows vs POSIX)
 */

import { homedir, platform } from "os";
import { join } from "path";
import { existsSync } from "fs";

export interface Config {
  dbPath: string;
  platform: "win32" | "darwin" | "linux";
  isWindows: boolean;
}

/**
 * Detect the OpenCode database path based on platform
 * Windows: %APPDATA%/ai.opencode.desktop/opencode.db
 * POSIX (Linux/macOS): ~/.local/share/opencode/opencode.db
 */
export function detectDbPath(): string {
  const currentPlatform = platform();
  const isWin32 = currentPlatform === "win32";

  if (isWin32) {
    // Windows: %APPDATA%/ai.opencode.desktop/opencode.db
    const appdata = process.env.APPDATA;
    if (!appdata) {
      throw new Error(
        "APPDATA environment variable not set on Windows. Cannot locate OpenCode database."
      );
    }
    return join(appdata, "ai.opencode.desktop", "opencode.db");
  }

  // POSIX: ~/.local/share/opencode/opencode.db
  return join(homedir(), ".local", "share", "opencode", "opencode.db");
}

export function getConfig(): Config {
  const currentPlatform = platform() as "win32" | "darwin" | "linux";
  const dbPath = detectDbPath();

  return {
    dbPath,
    platform: currentPlatform,
    isWindows: currentPlatform === "win32",
  };
}

export function validateDbExists(dbPath: string): boolean {
  return existsSync(dbPath);
}
