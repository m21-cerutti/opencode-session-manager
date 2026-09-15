#!/usr/bin/env node
/**
 * setup-dev.ts
 *
 * Local development setup: npm link the plugin and update global opencode.jsonc.
 * Run after `pnpm install` and `pnpm build`.
 *
 * Steps:
 * 1. npm link — register this package globally
 * 2. cd ~/.config/opencode && npm link opencode-session-manager — symlink into node_modules
 * 3. Update ~/.config/opencode/opencode.jsonc to include the plugin in the "plugin" array
 *
 * Idempotent: safe to run multiple times.
 */

import { execSync } from "child_process";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { homedir } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { parse } from "jsonc-parser";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg_file = join(__dirname, "..", "package.json");
const pkg = JSON.parse(readFileSync(pkg_file, "utf-8"));

const config_dir = join(homedir(), ".config", "opencode");
const config_file = join(config_dir, "opencode.jsonc");
const plugin_name = pkg.name;
const plugin_version = pkg.version;

try {
  console.log("Setting up local development environment...\n");

  // Step 1: npm link
  console.log("1️⃣  Running npm link...");
  execSync("npm link", { cwd: process.cwd(), stdio: "inherit" });
  console.log("✓ Plugin registered globally\n");

  // Step 2: npm link in global config
  console.log("2️⃣  Linking into ~/.config/opencode/node_modules...");
  if (!existsSync(config_dir)) {
    console.log(`  Creating ${config_dir}...`);
    mkdirSync(config_dir, { recursive: true });
  }

  execSync(`npm link ${plugin_name}`, {
    cwd: config_dir,
    stdio: "inherit",
  });
  console.log("✓ Symlink created in node_modules\n");

  // Step 3: Update opencode.jsonc
  console.log(`3️⃣  Updating ${config_file}...`);

  let config = {};
  if (existsSync(config_file)) {
    const content = readFileSync(config_file, "utf-8");
    config = parse(content) || {};
  }

  // Ensure plugin array exists
  if (!config.plugin) {
    config.plugin = [];
  } else if (!Array.isArray(config.plugin)) {
    console.error(
      `❌ config.plugin is not an array (found: ${typeof config.plugin})`
    );
    process.exit(1);
  }

  // Remove old entries and add @{version}-dev (idempotent)
  const entry = `${plugin_name}@${plugin_version}-dev`;
  config.plugin = config.plugin.filter(
    (p) => !p.startsWith(`${plugin_name}@`)
  );
  config.plugin.push(entry);
  writeFileSync(config_file, JSON.stringify(config, null, 2) + "\n");
  console.log(`✓ Updated to "${entry}"\n`);

  console.log("✅ Setup complete!");
  console.log("\nDev workflow:");
  console.log("  1. Edit src/");
  console.log("  2. pnpm build");
  console.log("  3. Restart OpenCode to pick up changes");
  console.log("\nTo unlink later, run: npm unlink --global opencode-session-manager");
} catch (err: any) {
  console.error(`\n❌ Setup failed: ${err.message}`);
  process.exit(1);
}
