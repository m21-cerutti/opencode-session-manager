#!/usr/bin/env node
/**
 * Runtime-agnostic plugin load probe.
 *
 * Usage: <runtime> tests/load-plugin.mjs <path-to-module>
 *
 * Imports the given module and asserts it default-exports a V2 plugin
 * (`{ id, setup }`, from `Plugin.define`). Used by tests/desktop.test.ts and
 * tests/verify-desktop.ps1; works under plain `node` and `bun`.
 *
 * Exit codes:
 *   0  module loaded and default export is a V2 plugin object
 *   1  module loaded but default export is missing / wrong shape
 *   2  module failed to load (syntax, resolution, runtime error)
 */

const target = process.argv[2]

if (!target) {
	console.error("usage: load-plugin.mjs <path-to-module>")
	process.exit(2)
}

const url = target.startsWith("file:") ? target : new URL(`file://${target.replace(/\\/g, "/")}`).href

let mod
try {
	mod = await import(url)
} catch (error) {
	console.error(`LOAD_FAIL ${error?.constructor?.name ?? "Error"}: ${error?.message ?? error}`)
	if (error?.code) console.error(`code: ${error.code}`)
	process.exit(2)
}

const exported = Object.keys(mod).join(", ") || "(none)"

// V2 plugin shape (`Plugin.define`): `{ id: string, setup: function }`.
const plugin = mod.default
if (!plugin || typeof plugin !== "object" || typeof plugin.id !== "string" || typeof plugin.setup !== "function") {
	console.error(`SHAPE_FAIL default export is not a V2 plugin { id, setup }. exports: ${exported}`)
	process.exit(1)
}

console.log(`LOAD_OK runtime=${process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.versions.node}`} exports: ${exported}`)
process.exit(0)
