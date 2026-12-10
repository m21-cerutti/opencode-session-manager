#!/usr/bin/env node
/**
 * setup-dev.ts - wire this checkout into OpenCode V2 for local development.
 *
 * Usage: setup-dev.ts [--dry-run] [--uninstall]
 * Config dir: $OPENCODE_CONFIG_DIR, default ~/.config/opencode.
 *
 * Steps (idempotent):
 * 1. Junction <config>/node_modules/<name> -> this repo. Same layout `npm link`
 *    produces on Windows, minus the global hop: no global npm prefix change and
 *    no pruning of sibling links (`npm link <pkg>` rewrites the whole tree).
 * 2. Shim <config>/plugins/<name>.js: `export { default } from "<name>"`.
 *    V2 scans the `plugin/` and `plugins/` dirs of every config directory and
 *    imports .js/.ts files directly; the bare import resolves through step 1.
 *    The loader requires `default` = { id, effect | setup }.
 * 3. Read-only check of opencode.json(c): never written. An entry for this
 *    package in `plugins` would load it a second time (discovered sources and
 *    configured sources are concatenated); a V1 `plugin` entry is an npm spec.
 *    The script prints what to remove instead.
 *
 * --uninstall removes only the junction (if it points at this repo) and the
 * shim (if it is the re-export written here).
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

type Pkg = {
  name: string
  main?: string
  peerDependencies?: Record<string, string>
}

const dryRun = process.argv.includes("--dry-run")
const uninstall = process.argv.includes("--uninstall")
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const pkg: Pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf-8"))
const configDir = process.env.OPENCODE_CONFIG_DIR || join(homedir(), ".config", "opencode")
const link = join(configDir, "node_modules", ...pkg.name.split("/"))
const shim = join(configDir, "plugins", `${pkg.name.replace(/\//g, "-")}.js`)
const reexport = `export { default } from "${pkg.name}"`
const shimText = `// Written by ${pkg.name} scripts/setup-dev.ts (dev wiring, OpenCode V2).
// Re-exports the linked development checkout: ${repo}
${reexport}
`

function main() {
  console.log(`${pkg.name}: ${uninstall ? "uninstall" : "setup"}${dryRun ? " (dry run, nothing written)" : ""}`)
  console.log(`  repo:       ${repo}`)
  console.log(`  config dir: ${configDir}`)
  if (uninstall) {
    removeLink()
    removeShim()
    console.log("Done. A global link from an older `npm link` run, if any, stays: `npm unlink --global " + pkg.name + "`.")
    return
  }
  warnPluginShape()
  // Refuse before any write, so a conflict never leaves a half-wired state.
  if (linkState() === "directory") {
    throw new Error(`${link} is a real directory (installed copy?). Remove it by hand, then re-run.`)
  }
  if (existsSync(shim) && !isOurShim()) throw new Error(`${shim} exists and is not a ${pkg.name} re-export. Move it, then re-run.`)
  ensureLink()
  ensureShim()
  checkConfig()
  console.log("Done. Next: `pnpm build`, then fully quit and relaunch OpenCode (service/CLI/Desktop; `opencode reload` may keep old bundle cached).")
  console.log("Verify the new bundle by checking a tool description against `dist/session-manager.js`.")
}

function warnPluginShape() {
  const entry = join(repo, pkg.main ?? "dist/index.js")
  if (!existsSync(entry)) console.log(`  WARN  ${entry} missing: run \`pnpm build\` before starting OpenCode.`)
  if (pkg.peerDependencies?.["@opencode/plugin"]) return
  console.log("  WARN  package does not target V2 (@opencode/plugin peer missing). setup:dev only wires;")
  console.log('        V2 rejects the V1 export with "Plugin must export a default definition" until the V2 port lands.')
}

function ensureLink() {
  const state = linkState()
  if (state === "ours") return console.log(`  ok    link ${link} -> repo (already)`)
  if (state === "foreign") console.log(`  info  link ${link} points elsewhere; replacing`)
  if (dryRun) return console.log(`  plan  link ${link} -> ${repo}`)
  if (state === "foreign") unlinkSync(link)
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(repo, link, "junction")
  console.log(`  done  link ${link} -> ${repo}`)
}

function ensureShim() {
  if (existsSync(shim) && readFileSync(shim, "utf-8") === shimText) return console.log(`  ok    shim ${shim} (already)`)
  if (dryRun) return console.log(`  plan  write shim ${shim}`)
  mkdirSync(dirname(shim), { recursive: true })
  writeFileSync(shim, shimText)
  console.log(`  done  shim ${shim}`)
}

function checkConfig() {
  const quoted = new RegExp(`"${pkg.name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(@[^"]*)?"`)
  const hits = ["opencode.jsonc", "opencode.json"]
    .map((file) => join(configDir, file))
    .filter((file) => existsSync(file) && quoted.test(readFileSync(file, "utf-8")))
  if (hits.length === 0) return console.log("  ok    config does not list the package (not edited)")
  hits.forEach((file) => {
    console.log(`  ACTION ${file} mentions "${pkg.name}". Remove it from \`plugin\` / \`plugins\` by hand:`)
    console.log("         the plugins/ shim loads it; a `plugins` entry loads it twice, a `plugin` entry is a V1 npm spec.")
  })
}

function removeLink() {
  const state = linkState()
  if (state !== "ours") return console.log(`  skip  link ${link} (${state === "missing" ? "missing" : `${state}, not this repo`})`)
  if (dryRun) return console.log(`  plan  remove link ${link}`)
  unlinkSync(link)
  console.log(`  done  removed link ${link}`)
}

function removeShim() {
  if (!existsSync(shim)) return console.log(`  skip  shim ${shim} (missing)`)
  if (!isOurShim()) return console.log(`  skip  shim ${shim} (not a ${pkg.name} re-export)`)
  if (dryRun) return console.log(`  plan  remove shim ${shim}`)
  unlinkSync(shim)
  console.log(`  done  removed shim ${shim}`)
}

// An older V1 setup:dev shim has a different header but the same re-export line.
function isOurShim() {
  return readFileSync(shim, "utf-8").includes(reexport)
}

function linkState(): "missing" | "ours" | "foreign" | "directory" {
  const stat = lstatSafe(link)
  if (!stat) return "missing"
  // Junctions report as symbolic links. existsSync follows the link, so a
  // dangling one (deleted checkout) counts as foreign and gets replaced.
  if (!stat.isSymbolicLink()) return "directory"
  if (!existsSync(link)) return "foreign"
  return realpathSync(link) === realpathSync(repo) ? "ours" : "foreign"
}

function lstatSafe(file: string) {
  try {
    return lstatSync(file)
  } catch {
    return undefined
  }
}

try {
  main()
} catch (error) {
  console.error(`FAILED: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
