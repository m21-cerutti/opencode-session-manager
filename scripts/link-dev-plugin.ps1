#Requires -Version 7.0
<#
.SYNOPSIS
    Non-destructively replace the installed opencode plugin copy with symlinks
    into this repo's src/plugin/ tree, for local development.

.DESCRIPTION
    OpenCode Desktop/CLI loads plugins by file presence under
    <opencode config>/plugins/. When developing this plugin, you want that
    location to point at your working tree instead of a stale installed
    copy, so edits are picked up without a manual re-copy/publish step.

    CLI ONLY. These symlinks point at TypeScript sources that use directory
    and extensionless imports. The OpenCode CLI runs on Bun and handles that;
    OpenCode Desktop runs on Electron's Node, which rejects it (strip-only
    TypeScript, no directory imports) and fails silently. For Desktop, install
    the bundled dist/*.js instead - see README "Installation" options - and
    verify with `pnpm build && opencode debug agent build --tool session_list`.

    For each mapped item this script:
      1. Skips it if already a symlink pointing at the correct target
         (idempotent - safe to re-run).
      2. Refuses to touch it if it is a plain file/dir with uncommitted git
         changes in the plugins repo, unless -Force is passed (so you never
         silently lose in-progress edits made directly in the installed copy).
      3. Removes the existing plain file/dir and creates a symlink in its
         place (file symlink for files, directory symlink for dirs).

.PARAMETER RepoRoot
    Path to this repo's checkout. Defaults to the parent of this script's
    directory (scripts/..).

.PARAMETER PluginsDir
    Path to the opencode plugins directory to link into. Defaults to
    <user home>/.config/opencode/plugins.

.PARAMETER WhatIf
    Preview changes without creating/removing anything (built-in
    ShouldProcess support).

.PARAMETER Force
    Allow replacing a plain file/dir even if it has uncommitted git changes.

.EXAMPLE
    pwsh scripts/link-dev-plugin.ps1 -WhatIf

.EXAMPLE
    pwsh scripts/link-dev-plugin.ps1
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path,
    [string]$PluginsDir = (Join-Path $env:USERPROFILE ".config\opencode\plugins"),
    [switch]$Force
)

$ErrorActionPreference = "Stop"

# Relative paths (under src/plugin/ and PluginsDir respectively) to link.
# For session-manager, we only link the main entry point (index.ts and supporting dirs once runtime is added).
$Links = @(
    @{ Name = "index.ts"; Kind = "file" }
)

function Test-IsSymlinkTo {
    param([System.IO.FileSystemInfo]$Item, [string]$ExpectedTarget)
    if (-not $Item.LinkType) { return $false }
    $actual = $Item.Target
    if ($actual -is [System.Array]) { $actual = $actual[0] }
    return [string]::Equals(
        [System.IO.Path]::GetFullPath($actual),
        [System.IO.Path]::GetFullPath($ExpectedTarget),
        [System.StringComparison]::OrdinalIgnoreCase
    )
}

function Test-HasUncommittedChanges {
    param([string]$RepoDir, [string]$RelativePath)
    Push-Location $RepoDir
    try {
        $status = git status --porcelain -- $RelativePath 2>$null
        return -not [string]::IsNullOrWhiteSpace($status)
    } finally {
        Pop-Location
    }
}

$srcRoot = Join-Path $RepoRoot "src\plugin"
if (-not (Test-Path -LiteralPath $srcRoot)) {
    throw "src/plugin not found under RepoRoot '$RepoRoot' (looked for '$srcRoot')."
}
if (-not (Test-Path -LiteralPath $PluginsDir)) {
    throw "PluginsDir '$PluginsDir' does not exist."
}

# Find the git repo that owns PluginsDir, if any (used for the uncommitted-changes guard).
$pluginsGitRoot = $null
try {
    Push-Location $PluginsDir
    $topLevel = git rev-parse --show-toplevel 2>$null
    if ($LASTEXITCODE -eq 0) { $pluginsGitRoot = $topLevel.Trim() }
} finally {
    Pop-Location
}

$results = @()

foreach ($link in $Links) {
    $name = $link.Name
    $kind = $link.Kind
    $target = Join-Path $srcRoot $name
    $linkPath = Join-Path $PluginsDir $name

    if (-not (Test-Path -LiteralPath $target)) {
        Write-Warning "Skip '$name': source '$target' does not exist."
        continue
    }

    if (Test-Path -LiteralPath $linkPath) {
        $existing = Get-Item -LiteralPath $linkPath -Force
        if (Test-IsSymlinkTo -Item $existing -ExpectedTarget $target) {
            Write-Host "OK      $name -> already linked to $target"
            $results += [pscustomobject]@{ Name = $name; Action = "skipped (already linked)" }
            continue
        }

        if ($pluginsGitRoot -and -not $Force) {
            $relative = [System.IO.Path]::GetRelativePath($pluginsGitRoot, $linkPath)
            if (Test-HasUncommittedChanges -RepoDir $pluginsGitRoot -RelativePath $relative) {
                Write-Warning "Skip '$name': has uncommitted changes in '$pluginsGitRoot' (use -Force to override)."
                $results += [pscustomobject]@{ Name = $name; Action = "skipped (uncommitted changes)" }
                continue
            }
        }

        if ($PSCmdlet.ShouldProcess($linkPath, "Remove existing $kind and replace with symlink")) {
            Remove-Item -LiteralPath $linkPath -Recurse -Force
        }
    }

    if ($PSCmdlet.ShouldProcess($linkPath, "Create symlink -> $target")) {
        New-Item -ItemType SymbolicLink -Path $linkPath -Target $target | Out-Null
        Write-Host "LINKED  $name -> $target"
        $results += [pscustomobject]@{ Name = $name; Action = "linked" }
    }
}

$results | Format-Table -AutoSize
