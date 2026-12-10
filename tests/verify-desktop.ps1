<#
.SYNOPSIS
    Verifies the session manager plugin loads under the OpenCode Desktop runtime.

.DESCRIPTION
    OpenCode Desktop runs its server in Electron's Node runtime, which loads
    TypeScript in *strip-only* mode and does not support directory or
    extensionless imports. That makes the Desktop load path much stricter than
    the CLI's Bun runtime: code that works in the CLI can silently fail to load
    in Desktop (no error is written to the shared log).

    Two checks:

      1. STATIC (always runs, no Desktop window needed)
         Imports dist/session-manager.js with tests/load-plugin.mjs under Electron's
         bundled Node (ELECTRON_RUN_AS_NODE=1), through BOTH resolution paths
         that matter. The bundle keeps @opencode-ai/* external (see
         tsup.config.ts), so those imports are resolved at load time and the
         resolving directory decides which copy is used:

           1a. LINKED - the bundle is imported where it lies, so the peer
               dependency resolves from THIS REPO's node_modules. That is what
               Desktop does in development: it loads the plugin through
               ~/.config/opencode/node_modules/<pkg>, a symlink to this repo,
               and Node resolves a symlink to its realpath before resolving
               the imports inside it.
           1b. GLOBAL - a copy is staged next to the global OpenCode config,
               so the peer dependency resolves to the globally installed
               @opencode-ai/plugin. That is the npm-installed case. The staged
               copy is removed afterwards.

         Both must pass. 1b alone is not enough: a peer dependency that Node's
         ESM loader rejects (e.g. @opencode-ai/plugin 0.15.x, whose own
         dist/index.js does an extensionless `export * from "./tool"`) fails
         only under 1a, and Desktop then drops the plugin with nothing in the
         log.

      2. LIVE (only when Desktop is running and credentials are available)
         Queries the running Desktop server's /experimental/tool endpoint and
         asserts all ten session manager tools are exposed for this directory.
         Credentials come from OPENCODE_SERVER_USERNAME /
         OPENCODE_SERVER_PASSWORD, which Desktop sets in the environment of
         the shells it spawns.

    Windows / PowerShell 7+ only.

.EXAMPLE
    pwsh -NoProfile -File tests/verify-desktop.ps1

.EXAMPLE
    pwsh -NoProfile -File tests/verify-desktop.ps1 -SkipLive
#>
[CmdletBinding()]
param(
    [string]$Directory = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path,
    [string]$Bundle,
    [string]$DesktopExe = (Join-Path $env:LOCALAPPDATA "Programs\@opencode-aidesktop\OpenCode.exe"),
    [string]$ConfigDir = (Join-Path $env:USERPROFILE ".config\opencode"),
    [switch]$SkipLive
)

$ErrorActionPreference = "Stop"

function Fail([string]$Message) {
    Write-Host "FAIL  $Message" -ForegroundColor Red
    exit 1
}

function Pass([string]$Message) {
    Write-Host "PASS  $Message" -ForegroundColor Green
}

function Skip([string]$Message) {
    Write-Host "SKIP  $Message" -ForegroundColor Yellow
}

if (-not $Bundle) {
     $Bundle = Join-Path $Directory "dist\session-manager.js"
}

if (-not (Test-Path -LiteralPath $Bundle)) {
    Fail "bundle not found: $Bundle (run 'pnpm build' first)"
}

if (-not (Test-Path -LiteralPath $DesktopExe)) {
    Fail "OpenCode Desktop not found: $DesktopExe"
}

if (-not (Test-Path -LiteralPath $ConfigDir)) {
    Fail "global config dir not found: $ConfigDir"
}

$probe = Join-Path $PSScriptRoot "load-plugin.mjs"
if (-not (Test-Path -LiteralPath $probe)) {
    Fail "probe not found: $probe"
}

# ---------------------------------------------------------------- static check

function Invoke-LoadProbe([string]$Target) {
    $previous = $env:ELECTRON_RUN_AS_NODE
    try {
        $env:ELECTRON_RUN_AS_NODE = "1"
        $output = & $DesktopExe $probe $Target 2>&1 | Out-String
        $code = $LASTEXITCODE
    }
    finally {
        $env:ELECTRON_RUN_AS_NODE = $previous
    }

    Write-Host $output.Trim()
    return $code
}

$causes = "Common causes: a peer dependency whose own ESM is not loadable by Node (extensionless or directory imports), or TypeScript parameter properties, enums or decorators leaking into the bundle."

Write-Host "== static 1a: import bundle in place (peer deps resolve from this repo) =="
Write-Host "import $Bundle"

$exit = Invoke-LoadProbe $Bundle

if ($exit -ne 0) {
    Fail "bundle does not load from its own directory (exit $exit). This is the path Desktop uses in development, via the ~/.config/opencode/node_modules symlink to this repo, so Desktop will silently drop the plugin. $causes"
}

Pass "bundle loads with this repo's dependencies (Desktop's linked path)."

# The linked path only matters if the global symlink actually points here.
$pkgName = (Get-Content -LiteralPath (Join-Path $Directory "package.json") -Raw | ConvertFrom-Json).name
$linked = Join-Path $ConfigDir "node_modules\$($pkgName -replace '/', '\')"

if (Test-Path -LiteralPath $linked) {
    $target = (Get-Item -LiteralPath $linked).ResolvedTarget
    if ($target -and (Resolve-Path -LiteralPath $target).Path -ne (Resolve-Path -LiteralPath $Directory).Path) {
        Fail "$linked points at $target, not $Directory. Desktop is loading a different checkout; run 'pnpm setup:dev'."
    }
    Pass "$linked resolves to this repo."
}
else {
    Skip "$linked not found - Desktop is not loading this checkout via npm link (run 'pnpm setup:dev' for local development)."
}

Write-Host ""
Write-Host "== static 1b: import staged copy (peer deps resolve from global config) =="

$staged = Join-Path $ConfigDir ("verify-desktop-{0}.mjs" -f ([guid]::NewGuid().ToString("N")))

try {
    Copy-Item -LiteralPath $Bundle -Destination $staged -Force
    Write-Host "import $staged"
    $exit = Invoke-LoadProbe $staged
}
finally {
    Remove-Item -LiteralPath $staged -Force -ErrorAction SilentlyContinue
}

if ($exit -ne 0) {
    Fail "bundle does not load against the globally installed dependencies (exit $exit). That is how an npm-installed copy loads. $causes"
}

Pass "bundle loads with the global config's dependencies (npm-installed path)."

# ------------------------------------------------------------------ live check

if ($SkipLive) {
    Skip "live Desktop API check disabled (-SkipLive)."
    exit 0
}

Write-Host ""
Write-Host "== live: query the running Desktop server's tool list =="

$procs = @(Get-Process -Name OpenCode -ErrorAction SilentlyContinue)
if ($procs.Count -eq 0) {
    Skip "OpenCode Desktop is not running."
    exit 0
}

if (-not $env:OPENCODE_SERVER_PASSWORD) {
    Skip "OPENCODE_SERVER_PASSWORD not set (run this from a shell spawned by Desktop)."
    exit 0
}

$pids = $procs.Id
$port = (Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
    Where-Object { $_.OwningProcess -in $pids } |
    Select-Object -First 1).LocalPort

if (-not $port) {
    Skip "could not find the Desktop server's listening port."
    exit 0
}

$user = if ($env:OPENCODE_SERVER_USERNAME) { $env:OPENCODE_SERVER_USERNAME } else { "opencode" }
$credential = [pscredential]::new($user, (ConvertTo-SecureString $env:OPENCODE_SERVER_PASSWORD -AsPlainText -Force))
$uri = "http://127.0.0.1:$port/experimental/tool?directory=$([uri]::EscapeDataString($Directory))&provider=anthropic&model=claude-opus-5"

Write-Host "GET $uri"

try {
    $tools = Invoke-RestMethod -Uri $uri -Authentication Basic -Credential $credential -AllowUnencryptedAuthentication
}
catch {
    Fail "Desktop API request failed: $($_.Exception.Message)"
}

$ids = @($tools | ForEach-Object { $_.id })
# TODO(SM.gap): V2 desktop hosts plugins in the Bun CLI service, not in
# Electron, and this V1 /experimental/tool route is UNVERIFIED on V2.
$missing = @("session_get_current_id", "session_read_transcript", "session_export", "session_handoff", "session_delete", "session_analyze", "session_list", "session_search", "session_notify", "session_rename", "session_permissions") | Where-Object { $ids -notcontains $_ }

if ($missing.Count -gt 0) {
     Write-Host "tools exposed: $($ids -join ', ')"
     Fail "missing from the running Desktop session: $($missing -join ', '). The bundle loads, so check that ~/.config/opencode/plugins/ points at dist/session-manager.js (not the TypeScript sources) and restart Desktop."
}

Pass "All 11 session manager tools are exposed by the running Desktop server."
exit 0
