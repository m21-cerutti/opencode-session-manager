#!/usr/bin/env pwsh
<#
.SYNOPSIS
    Lint markdown files against templates using the global markdown-template-lint skill.

.DESCRIPTION
    Thin wrapper: defines this project's template-target pairs, then delegates
    all linting/reporting logic to the shared core script
    (skills/markdown-template-lint/scripts/lint_markdown_core.ps1).

    Template-target pairs:
    - templates/adr.md -> docs/adr/*.md (Architecture Decision Records)

.EXAMPLE
    ./scripts/lint_markdown.ps1
#>

param()

$pairs = @(
    @{
        template    = "templates/adr.md"
        targetDir   = "docs/adr"
        description = "Architecture Decision Records"
        Recurse     = $false
    }
)

$repoRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)

. "$env:USERPROFILE\.config\opencode\skills\markdown-template-lint\scripts\lint_markdown_core.ps1"

exit (Invoke-MarkdownTemplateLint -Pairs $pairs -RepoRoot $repoRoot)
