---
# [filename:case:snake_case]
id: 0000_record_template  # [presence:required] [value:filename] [format:snake_case]
title: Short imperative statement of the decision  # [presence:required]
status: Proposed | Accepted | Superseded | Deprecated | Rejected  # [presence:required]
date: 2026-08-30  # [presence:required] type=date
tags: [backend, storage]  # [presence:optional] [format:elements:kebab-case] [count:max:6]
supersedes: 0000_other_record  # [presence:optional]
superseded_by: 0000_other_record  # [presence:optional]
---

# ADR [pattern:"ADR{text}"]

One-sentence restatement of the decision, readable on its own.

## Context [content:non-empty]

Forces at play: constraints, existing code to reuse, scale figures, prior art,
what breaks if nothing is decided. State facts, not preferences.

## Decision [content:non-empty]

What was chosen, in the present tense: "The backend uses X."
Include the concrete shape (names, folders, protocols) that follows from it.

## Options Considered [presence:optional] [content:table]

| Option          | Pros                | Cons          | Verdict  |
| --------------- | ------------------- | ------------- | -------- |
| Chosen option   | why it wins         | what it costs | Chosen   |
| Rejected option | what was attractive | why it lost   | Rejected |

## Research [presence:optional]

Distilled findings that justified the decision above: versions checked,
source comparisons, key facts. Inline them here rather than linking a working
file, especially one that is gitignored or otherwise never committed —
readers of this record must be able to verify the claim without it. Cite only
sources a future reader can reach: published documentation, a package
registry, or another file already committed in this repo.

## Consequences [presence:optional] [content:list]

- Positive consequence.
- Negative consequence or accepted cost.
- Follow-up work this decision creates.

## Notes [presence:optional]

Links, benchmarks, open questions, revisit triggers.

## Authoring checklist [presence:template-only]

- `id` equals the filename stem, kebab-case, prefixed with a 4-digit number.
- `status` starts at `Proposed`; flip to `Accepted` only once the decision is live.
- `## Options Considered` keeps at least one rejected option — an ADR with a
  single option documents nothing.
- Delete this section before saving the record.
