---
id: 0003_development_plugin_wiring
title: Wire the development build through a config-dir junction and a plugins shim
status: Accepted
date: 2026-09-16
tags: [plugin, development, packaging, opencode-v2, junction]
---

# ADR - Development plugin wiring

`pnpm setup:dev` creates a junction from `<config>/node_modules/<name>` to this
checkout and writes a one-line shim in `<config>/plugins/`. It never edits
`opencode.json(c)`. `<config>` is `$OPENCODE_CONFIG_DIR`, default
`~/.config/opencode`.

This decision and script originated in the sibling project
[`opencode-git-worktree`](https://github.com/m21-cerutti/opencode-git-worktree)
(see its
[ADR 0004](https://github.com/m21-cerutti/opencode-git-worktree/blob/main/docs/adr/0004_development_plugin_wiring.md)).
`scripts/setup-dev.ts` is identical in both repos and in `sensitive-guard`.

## Context

- OpenCode V2 scans the `plugin/` and `plugins/` directories of every config
  directory and imports the `.js` or `.ts` files found there directly. The
  loader requires a default export shaped `{ id, effect | setup }`.
- A bare specifier inside such a file resolves through
  `<config>/node_modules`. A junction there to this checkout is the same layout
  `npm link` produces on Windows.
- Config entries and discovered files are concatenated, not merged. A
  `plugins` entry for this package would load it twice. A V1 `plugin` entry is
  an npm spec, which cannot work for an unpublished package.
- The original wiring (see History in Notes) used a two-step `npm link`, a
  global npm prefix change, config edits and cache cleanup. Those moving parts
  are what V2 makes unnecessary.
- This package still targets V1 (peer `@opencode-ai/plugin`, not
  `@opencode/plugin`). V2 rejects the V1 export with "Plugin must export a
  default definition". Wiring works today, loading waits for the V2 port.

## Decision

`scripts/setup-dev.ts` (npm scripts `setup:dev`, `setup:dev:dry`,
`setup:dev:uninstall`; flags `--dry-run`, `--uninstall`) runs three idempotent
steps. It reads the package name from `package.json`. The shim file name
replaces `/` in the name with `-`.

1. Junction `<config>/node_modules/<name>` to this repository. No global hop
   and no change to the global npm prefix.
2. Shim `<config>/plugins/<name>.js` containing
   `export { default } from "<name>"`. V2 imports it, and the bare import
   resolves through the junction to the package `main`
   (`dist/session-manager.js`).
3. Read-only check of `opencode.jsonc` and `opencode.json`. The script never
   writes them. If either mentions the package, it prints an `ACTION` line and
   the owner removes the entry by hand. There is no cache cleanup and no
   `jsonc-parser` edit any more.

Safety rules:

- Before any write, it refuses if the link path is a real directory, or if the
  shim exists and is not a re-export of this package.
- A foreign or dangling junction is replaced.
- It prints `WARN` if the `dist` entry (package `main`) is missing (run
  `pnpm build`) or if the package has no `@opencode/plugin` peer.
- `--uninstall` removes only a junction that points at this repository and a
  shim that contains the re-export.

The runner is `node --import tsx scripts/setup-dev.ts`.

End users are unaffected: they copy `dist/session-manager.js` into
`~/.config/opencode/plugins/`.

## Options Considered

| Option                                 | Pros                                                                                  | Cons                                                                                                   | Verdict                                |
| -------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | -------------------------------------- |
| Junction plus `plugins/<name>.js` shim | No global npm state; one hop; no config edits; rebuild is picked up from the checkout | Generated files outside the repo; needs `pnpm build` and a reload                                      | Chosen                                 |
| Keep two-step `npm link`               | Known layout                                                                          | Global npm state; two hops; `npm install` or prune can remove it; needs config edits and cache cleanup | Rejected                               |
| Path entry in config `plugins`         | Declarative                                                                           | V2 skips local file path entries with a warning, and it would double-load with the discovered shim     | Rejected                               |
| Copy `dist` into `plugins/`            | Same as the end-user install                                                          | Stale copies, no live rebuild                                                                          | Rejected for dev, kept as user install |

## Consequences

- After `pnpm build`, fully quit and relaunch OpenCode (service/CLI/Desktop); `opencode reload` may keep the old bundle cached.
- `setup:dev` is safe to re-run. A version bump does not unload the plugin,
  because no version-keyed cache is involved.
- `opencode.json(c)` must not list this package. The script reports it but
  does not fix it.
- An old global link from the previous wiring stays until the owner runs
  `npm unlink --global opencode-session-manager`.
- Two artefacts outside the repository are part of the dev environment (the
  junction and the shim), so both must be checked when "it works on my
  machine" is in doubt.
- Undo with `pnpm setup:dev:uninstall`.

## Notes

- Plugin loading documentation: <https://opencode.ai/docs/plugins>.
- Absence of errors in `~/.local/share/opencode/log/` is not evidence that a
  plugin loaded. Check the tool list instead (for example
  `opencode debug agent build --tool session_list`).
- `tests/desktop.test.ts` (Vitest) still does not assert the dev link or the
  `plugins/` shim. It only checks that the `dist` bundle and declarations exist
  and type-check.
- `tests/verify-desktop.ps1` (`pnpm test:desktop`) static check 1a does assert
  that `<config>/node_modules/<name>` resolves to this repository. The old
  "gap vs. the sibling project" is therefore closed for the link. It does not
  check the `plugins/` shim. Found by reading the script, not by running it
  against a junction.
- Unverified:
  - Live load of the shim in V2. `setup-dev.ts` was run only against a temp
    config dir, never against a real V2 host.
  - Bun versus Node as plugin host (LV-11).
  - ES module cache may prevent hot reload; full OpenCode restart required after rebuild.
  - Whether the linked repo's own `effect` copy conflicts with the
    host-provided one (spike SG-P5, tracked in `sensitive-guard`).
- History: the original decision (2026-09-16) was `npm link` plus a plugins
  re-export plus plugin-array and cache cleanup, verified on 2026-09-16 in the
  sibling project. It was replaced in place on 2026-10-18 by the V2 wiring
  above. This project adopted the original wiring preventively and did not hit
  the version-bump incident itself.
