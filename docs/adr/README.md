# Architecture Decision Records (ADRs)

This directory contains architecture decisions for the opencode-session-manager project.

## Index

| ADR | Title | Status | Date |
|-----|-------|--------|------|
| [0001](0001_monolithic_vs_ecosystem.md) | Build a monolithic session-management plugin instead of integrating 5+ ecosystem solutions | Accepted | 2026-09-15 |

## Format

ADRs follow the template in `0000_template.md` with YAML frontmatter:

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

1. Copy `0000_template.md` to `NNNN_new_decision_title.md`
2. Fill in all sections (Context, Decision, Rationale, Consequences, Alternatives)
3. Include evidence and tradeoff analysis
4. Add to the index above
5. Link from relevant code comments or documentation

## References

- [ADR format](https://adr.github.io/) — standard architectural decision record template
- [opencode-git-worktree ADRs](../../../opencode-git-worktree/docs/adr/) — reference implementation
