---
id: 0003_development_plugin_wiring
title: Wire the development build through a plugins re-export, not the plugin array
status: Accepted
date: 2026-09-16
tags: [plugin, development, packaging, opencode-desktop, npm-link]
---

# ADR - Development plugin wiring

`pnpm setup:dev` links this checkout globally and writes a one-line
re-export file into `~/.config/opencode/plugins/`, instead of listing the
package in the `plugin` array of `~/.config/opencode/opencode.jsonc`. The
array entry cannot work for an unpublished package, and its failure mode is
silent.

This decision and script were originated in the sibling project
[`opencode-git-worktree`](https://github.com/m21-cerutti/opencode-git-worktree)
— see its
[ADR 0004](https://github.com/m21-cerutti/opencode-git-worktree/blob/main/docs/adr/0004_development_plugin_wiring.md)
for the incident that surfaced the failure mode. This project adopts the
same wiring preventively, before hitting the same version-bump breakage,
rather than after.

## Context

OpenCode loads global plugins from two places, and they resolve differently:

- **`~/.config/opencode/plugins/*.js`** — imported directly from that
  directory. Bare specifiers inside resolve through
  `~/.config/opencode/node_modules`, which is exactly where `npm link <name>`
  puts its symlink to a local checkout.
- **the `"plugin"` array in `opencode.jsonc`** — each entry is an npm spec.
  At startup OpenCode installs it into
  `~/.cache/opencode/packages/<name>@<version>/` and imports it from there.
  `~/.config/opencode/node_modules` is never consulted.

The development setup previously used here combined `npm link` with a
`plugin` array entry carrying a `-dev` version suffix
(`opencode-session-manager@0.1.0-dev`). That entry never actually installed
anything usable: `0.1.0-dev` is not on the npm registry, so the install
fails, the cache directory (`~/.cache/opencode/packages/opencode-session-manager@0.1.0-dev/`)
is left empty, and the plugin is skipped — in the CLI *and* in Desktop —
with nothing written to `~/.local/share/opencode/log/opencode.log`. This
project had not yet bumped its version past `0.1.0`, so the symptom (tools
silently missing from the tool list on the next version bump) had not yet
been observed here; `opencode-git-worktree` hit it first when its version
moved from `0.1.0` to `1.0.0`.

## Decision

`scripts/setup-dev.ts` performs four idempotent steps:

1. `npm link` in this repository — registers the global symlink.
2. `npm link opencode-session-manager` from `~/.config/opencode` — puts the
   symlink where a bare specifier can find it.
3. Write `~/.config/opencode/plugins/opencode-session-manager.js` containing
   `export { default } from "opencode-session-manager"` — the file OpenCode
   actually imports. Steps 1 and 2 alone create a symlink that nothing
   imports; this file is what makes the link reachable.
4. Clean up the old wiring: delete every `plugin`-array entry matching the
   package name from `~/.config/opencode/opencode.jsonc`, and remove every
   `~/.cache/opencode/packages/opencode-session-manager@*` directory.

Config edits go through `jsonc-parser`'s `modify`/`applyEdits` so comments
and formatting survive, entries are removed in descending index order, and
the script aborts rather than guessing if the file fails to parse or
`plugin` is not an array.

The result is version-independent: re-running `setup:dev` after a version
bump reports no stale entry and no stale cache, and the plugin keeps
loading. Rebuilding (`pnpm build`) is still required, because the re-export
resolves to `dist/session-manager.js` via the package `main`, and Desktop
must be restarted to pick up a new bundle.

End users are unaffected: once published, an npm spec in the `plugin` array
will work normally — the array is only unusable for versions that do not
exist on the registry. Until then, end users should copy `dist/session-manager.js`
into `~/.config/opencode/plugins/` directly (README "Option B" dev symlink
path is CLI-only; a plain copy works in both runtimes).

## Options Considered

| Option | Pros | Cons | Verdict |
| --- | --- | --- | --- |
| `npm link` + `plugins/<name>.js` re-export | Works in CLI and Desktop; version-independent; edits stay in the checkout, so a rebuild is picked up with no re-install | Requires a generated file outside the repository; needs `pnpm build` before restart | Chosen |
| `plugin` array entry with a `-dev` version | Declarative, lives in the config file | The version is not on the registry, so the install fails, the cache directory is left empty and the plugin is skipped **silently**; breaks on every version bump | Rejected |
| `npm link` alone | One command | Nothing imports the symlink; the config directory's `node_modules` is only consulted for bare specifiers *from a file OpenCode loads*, and no such file exists | Rejected |
| Copy `dist/session-manager.js` into `plugins/` after each build | Matches the end-user install exactly; no linking | Every rebuild needs a manual copy; easy to test a stale bundle | Rejected for development, kept as the user-facing install |
| Hand-populate `~/.cache/opencode/packages/<name>@<version>/` | Keeps the `plugin` array entry working | Undocumented internal layout; must be redone on every version bump — this is precisely what broke the sibling project | Rejected |

## Consequences

- A version bump no longer unloads the plugin; `setup:dev` is safe to re-run
  at any time and reports no-ops when there is nothing to clean.
- `~/.config/opencode/opencode.jsonc` must never list this package while it
  is unpublished. `setup:dev` enforces that by deleting such entries.
- The dev loop is `pnpm build` then restart Desktop; the CLI picks up a new
  bundle on the next invocation.
- Desktop scans `~/.config/opencode/plugins/` only at startup, so the first
  `setup:dev` against an already-running Desktop leaves it unaware of the
  re-export file. Restarting Desktop is required after the first run.
- Undoing the setup means deleting
  `~/.config/opencode/plugins/opencode-session-manager.js` and running
  `npm unlink --global opencode-session-manager`.
- Two artefacts outside the repository are now part of the dev environment
  (the global link and the re-export file), so "it works on my machine"
  needs both to be checked.
- **Gap vs. the sibling project:** `opencode-git-worktree`'s
  `tests/verify-desktop.ps1` has a static check (1a) that asserts the
  `~/.config/opencode/node_modules/<name>` symlink resolves to that
  repository's own checkout. This project's `tests/desktop.test.ts` (Vitest)
  only checks that `dist/session-manager.js`/`dist/session-manager.d.ts`
  exist and type-check — it does not assert the dev symlink or the
  `plugins/` re-export file. Adding that check is tracked as follow-up work,
  not done as part of this ADR.

## Notes

- Plugin loading documentation: <https://opencode.ai/docs/plugins>.
- A failed `plugin`-array install produces no log line at all; absence of
  errors in `~/.local/share/opencode/log/` is not evidence that a plugin
  loaded. Check the tool list instead (e.g.
  `opencode debug agent build --tool session_list`).
- This ADR intentionally does not claim a live incident occurred in this
  project — see the sibling project's ADR 0004 for the actual root-cause
  investigation and verification steps. Here the same fix was applied
  proactively; verify locally with `pnpm setup:dev` followed by
  `opencode debug agent build --tool session_list` after a Desktop restart.
