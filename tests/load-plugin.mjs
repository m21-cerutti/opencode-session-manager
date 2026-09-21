#!/usr/bin/env node
/**
 * Runtime-agnostic plugin load probe.
 *
 * Usage: <runtime> tests/load-plugin.mjs <path-to-module>
 *
 * Imports the given module and asserts it default-exports a plugin factory.
 * Used by tests/verify-desktop.ps1 to load the bundle under the OpenCode
 * Desktop Electron/Node runtime, but works under plain `node` and `bun` too.
 *
 * Exit codes:
 *   0  module loaded and default export is a function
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

if (typeof mod.default !== "function") {
	console.error(`SHAPE_FAIL default export is ${typeof mod.default}, expected function. exports: ${exported}`)
	process.exit(1)
}

console.log(`LOAD_OK runtime=${process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.versions.node}`} exports: ${exported}`)
process.exit(0)
