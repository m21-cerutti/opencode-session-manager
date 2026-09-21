#!/usr/bin/env node
/**
 * setup-dev.ts
 *
 * Local development setup: npm link the plugin and register it as a global
 * local plugin. Run after `pnpm install` and `pnpm build`.
 *
 * Steps:
 * 1. npm link — register this package globally
 * 2. cd ~/.config/opencode && npm link <this plugin + every healthy sibling link>
 *    — symlink into node_modules without pruning the siblings
 * 3. Write ~/.config/opencode/plugins/<name>.js, a one-line re-export of the
 *    linked package
 * 4. Drop any "<name>@<version>" entry from the config's "plugin" array and
 *    purge the stale ~/.cache/opencode/packages/<name>@* install dirs
 *
 * Why steps 3 and 4 rather than listing the package in the "plugin" array:
 * OpenCode treats every entry of that array as an npm spec. It runs
 * `bun add <name>@<version>` into ~/.cache/opencode/packages/<name>@<version>/
 * and imports the result from THAT directory - the config dir's node_modules,
 * where `npm link` puts its symlink, is never consulted. A development-only
 * version such as "1.0.0-dev" does not exist on the registry, so the install
 * fails, the cache directory is left empty and the plugin is skipped with
 * nothing written to the log. Files in ~/.config/opencode/plugins/ are instead
 * imported directly, and a bare import inside one of them resolves from the
 * config dir's node_modules - which is exactly what `npm link` set up. The
 * re-export file is also version-independent, so bumping the package version
 * no longer silently unloads the plugin.
 *
 * Idempotent: safe to run multiple times.
 */

import { execSync } from "child_process";
import {
  readFileSync,
  writeFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
} from "fs";
import { homedir } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { parse, modify, applyEdits, type ParseError } from "jsonc-parser";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg_file = join(__dirname, "..", "package.json");
const pkg = JSON.parse(readFileSync(pkg_file, "utf-8"));

const config_dir = join(homedir(), ".config", "opencode");
const config_file = join(config_dir, "opencode.jsonc");
const plugin_name = pkg.name;

/**
 * Names of the packages currently symlinked (junctioned, on Windows) into
 * `node_modules`, scoped packages included. Dangling links - the global link
 * was removed, or the checkout was deleted - are skipped, because passing one
 * of those to `npm link` fails the whole command.
 */
function linked_packages(node_modules: string): string[] {
  if (!existsSync(node_modules)) return [];

  const names: string[] = [];

  const collect = (dir: string, prefix = "") => {
    for (const entry of readdirSync(dir)) {
      if (entry.startsWith(".")) continue;

      const full = join(dir, entry);

      if (prefix === "" && entry.startsWith("@")) {
        collect(full, `${entry}/`);
        continue;
      }

      let is_link = false;
      try {
        is_link = lstatSync(full).isSymbolicLink();
      } catch {
        continue;
      }

      // existsSync follows the link, so this rejects dangling ones too.
      if (is_link && existsSync(join(full, "package.json"))) {
        names.push(`${prefix}${entry}`);
      }
    }
  };

  collect(node_modules);
  return names;
}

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

  // `npm link <pkg>` rewrites the entire dependency tree of the target
  // directory, and ~/.config/opencode has no package.json declaring the other
  // linked plugins. npm therefore considers them extraneous and prunes them:
  // linking one plugin silently unlinks every sibling, whose re-export file in
  // plugins/ then fails to resolve and is dropped with nothing written to the
  // log. So re-link every healthy sibling in the same command.
  const node_modules = join(config_dir, "node_modules");
  const siblings = linked_packages(node_modules).filter((n) => n !== plugin_name);

  if (siblings.length > 0) {
    console.log(`  Preserving sibling link(s): ${siblings.join(", ")}`);
  }

  execSync(`npm link ${[...siblings, plugin_name].join(" ")}`, {
    cwd: config_dir,
    stdio: "inherit",
  });
  console.log("✓ Symlink created in node_modules\n");

  // Step 3: local plugin file
  const plugins_dir = join(config_dir, "plugins");
  const plugin_file = join(plugins_dir, `${plugin_name.replace(/\//g, "-")}.js`);
  // Resolved from this file's own directory, so it lands on the symlink that
  // step 2 created in ~/.config/opencode/node_modules.
  const plugin_source = `// Written by opencode-session-manager's 'pnpm setup:dev'.
// Re-exports the npm-linked development checkout of the plugin.
export { default } from "${plugin_name}"
`;

  console.log(`3️⃣  Writing ${plugin_file}...`);
  mkdirSync(plugins_dir, { recursive: true });

  if (existsSync(plugin_file) && readFileSync(plugin_file, "utf-8") === plugin_source) {
    console.log("✓ Already up to date\n");
  } else {
    writeFileSync(plugin_file, plugin_source);
    console.log("✓ Local plugin file written\n");
  }

  // Step 4a: drop any "plugin" array entry for this package
  console.log(`4️⃣  Cleaning up ${config_file}...`);

  // The global config is JSONC and is hand-maintained: it carries comments
  // explaining why each plugin is listed. Parsing it and writing the result
  // back with JSON.stringify would silently delete every comment and reflow
  // the whole file. So the edits below are surgical - jsonc-parser's `modify`
  // returns the minimal text edits for one node, and `applyEdits` splices
  // them into the original text. Everything else, comments included, is
  // byte-for-byte untouched. Only the single array element that changes is
  // rewritten, so comments *inside* the plugin array survive too.
  const content = existsSync(config_file)
    ? readFileSync(config_file, "utf-8")
    : "{}\n";

  // Abort rather than overwrite a config we failed to understand.
  const errors: ParseError[] = [];
  const config = parse(content, errors, { allowTrailingComma: true });
  if (errors.length > 0) {
    console.error(
      `❌ ${config_file} is not valid JSONC (${errors.length} parse error(s)); fix it by hand and re-run.`
    );
    process.exit(1);
  }

  const plugins: unknown = config?.plugin;
  if (plugins !== undefined && !Array.isArray(plugins)) {
    console.error(`❌ config.plugin is not an array (found: ${typeof plugins})`);
    process.exit(1);
  }

  const current: unknown[] = Array.isArray(plugins) ? plugins : [];
  const format = {
    formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" },
  };

  // Indices of any entry for this plugin, whatever version it pins. They can
  // only ever fail to install, so they all go.
  const owned = current
    .map((p, i) =>
      typeof p === "string" && (p === plugin_name || p.startsWith(`${plugin_name}@`)) ? i : -1
    )
    .filter((i) => i >= 0);

  if (owned.length === 0) {
    console.log("✓ No stale plugin entry in the config\n");
  } else {
    // Descending order so removing one does not shift the indices still to
    // be removed.
    let updated = content;
    for (const i of owned.slice().reverse()) {
      updated = applyEdits(updated, modify(updated, ["plugin", i], undefined, format));
    }
    writeFileSync(config_file, updated);
    console.log(`✓ Removed ${owned.length} stale entry/entries from the "plugin" array\n`);
  }

  // Step 4b: purge the cache dirs left behind by those failed installs.
  const cache_dir = join(homedir(), ".cache", "opencode", "packages");
  const stale = existsSync(cache_dir)
    ? readdirSync(cache_dir).filter((name) => name.startsWith(`${plugin_name}@`))
    : [];

  for (const name of stale) {
    rmSync(join(cache_dir, name), { recursive: true, force: true });
    console.log(`  Removed cache dir ${name}`);
  }
  console.log(
    stale.length > 0 ? "✓ Stale install cache purged\n" : "✓ No stale install cache\n"
  );

  console.log("✅ Setup complete!");
  console.log("\nDev workflow:");
  console.log("  1. Edit src/");
  console.log("  2. pnpm build");
  console.log("  3. Restart OpenCode to pick up changes");
  console.log(`\nTo undo, delete ${plugin_file} and run: npm unlink --global ${plugin_name}`);
} catch (err: any) {
  console.error(`\n❌ Setup failed: ${err.message}`);
  process.exit(1);
}
