---
id: adr-index
title: Architecture Decision Records (ADRs) Index
status: Proposed
date: 2026-09-15
tags: [documentation]
---

# Architecture Decision Records (ADRs)

This directory contains architecture decisions for the opencode-session-manager project.

## Index

| ADR | Title | Status | Date |
|-----|-------|--------|------|
| [0001](adr/0001_session_management_plugin.md) | Build a monolithic session-management plugin instead of integrating 5+ ecosystem solutions | Accepted | 2026-09-15 |
| [0002](adr/0002_sqlite_vs_cli_vs_api.md) | Query OpenCode session data via SQLite (not CLI or HTTP API) | Accepted | 2026-09-15 |

## Format

ADRs follow the template in `adr/0000_template.md` with YAML frontmatter:

```yaml
---
id: NNNN_decision_title
title: [Concise title]
status: Proposed | Accepted | Deprecated | Superseded by ADR XXXX
date: YYYY-MM-DD
tags: [category, scope]
---
```

## Writing an ADR

1. Copy `adr/0000_template.md` to `adr/NNNN_new_decision_title.md`
2. Fill in all sections (Context, Decision, Rationale, Consequences, Alternatives)
3. Include evidence and tradeoff analysis
4. Add to the index above
5. Link from relevant code comments or documentation

## References

- [ADR format](https://adr.github.io/) — standard architectural decision record template
- [opencode-git-worktree ADRs](https://github.com/m21-cerutti/opencode-git-worktree/tree/main/docs/adr) — reference implementation
