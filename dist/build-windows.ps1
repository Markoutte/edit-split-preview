<#
.SYNOPSIS
    Build ESP and package it as a Windows setup executable and an MSI.

.DESCRIPTION
    Compiles the release binary and the packaging tools, then writes two
    installers into dist/: a self-contained setup executable (stub + LZ4
    payload) and a Windows Installer package (.msi) built through the Windows
    Installer API. Both install ESP for the current user, without
    administrator rights, and both are written by the programs in src/bin/.

    The setup installs ESP under %LOCALAPPDATA%\Programs\ESP, adds a Start Menu
    shortcut and lists ESP under "Open with" for Markdown, CSV/TSV, todo.txt
    and Graphviz files, and puts an ESP entry with an uninstaller in
    Settings > Apps. The MSI does the same through Windows Installer, which
    also handles its own uninstall.

    The finished files are written to dist/ (or -OutDir) as
    ESP-<version>-windows-x64-setup.exe and ESP-<version>-windows-x64.msi. Both
    packers read their output back before returning: every payload file has to
    be in there.

.PARAMETER OutDir
    Directory for the finished installers. Defaults to dist/.

.PARAMETER NoBuild
    Reuse target\release\esp.exe, esp-setup.exe, mkinstaller.exe and mkmsi.exe
    instead of running cargo.

.EXAMPLE
    .\dist\build-windows.ps1

.EXAMPLE
    .\dist\build-windows.ps1 -NoBuild -OutDir D:\drop
#>
[CmdletBinding()]
param(
    [string]$OutDir = '',
    [switch]$NoBuild
)

$ErrorActionPreference = 'Stop'

# $PSScriptRoot is empty while parameter defaults are evaluated in Windows
# PowerShell 5.1, so resolve the script folder first and default -OutDir after.
$here = $PSScriptRoot
if (-not $here) { $here = Split-Path -Parent $MyInvocation.MyCommand.Path }
if (-not $OutDir) { $OutDir = $here }

$root = Split-Path -Parent $here

function Say([string]$Message) {
    Write-Host "==> $Message"
}

function Fail([string]$Message) {
    [Console]::Error.WriteLine("error: $Message")
    exit 1
}

# --- Preflight --------------------------------------------------------------
if ($env:OS -ne 'Windows_NT') {
    Fail 'the Windows setup must be built on Windows'
}

$cargoToml = Get-Content -LiteralPath (Join-Path $root 'Cargo.toml') -Raw
if ($cargoToml -notmatch '(?m)^version\s*=\s*"([^"]+)"') {
    Fail 'could not read the version from Cargo.toml'
}
$version = $Matches[1]

$target = Join-Path $root 'target\release'
$built = Join-Path $target 'esp.exe'
$stub = Join-Path $target 'esp-setup.exe'
$packer = Join-Path $target 'mkinstaller.exe'
$msiPacker = Join-Path $target 'mkmsi.exe'
$assets = Join-Path $root 'assets'

foreach ($required in @((Join-Path $assets 'index.html'), (Join-Path $root 'LICENSE'), (Join-Path $root 'THIRD_PARTY.md'))) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
        Fail "the payload is missing $(Split-Path -Leaf $required)"
    }
}

# --- Build ------------------------------------------------------------------
if ($NoBuild) {
    Say 'reusing the existing binaries (-NoBuild)'
} else {
    $cargo = Get-Command cargo -ErrorAction SilentlyContinue
    if (-not $cargo) {
        $candidate = Join-Path $env:USERPROFILE '.cargo\bin\cargo.exe'
        if (Test-Path -LiteralPath $candidate) {
            $cargo = $candidate
        }
    }
    if (-not $cargo) {
        Fail 'cargo was not found. Install Rust from https://rustup.rs first.'
    }
    $cargoExe = if ($cargo -is [System.Management.Automation.ApplicationInfo]) { $cargo.Source } else { [string]$cargo }

    Say 'cargo build --release'
    Push-Location $root
    try {
        & $cargoExe build --release
        if ($LASTEXITCODE -ne 0) {
            Fail "cargo build failed with exit code $LASTEXITCODE"
        }

        Say 'cargo build --release --features installer (setup stub and packers)'
        & $cargoExe build --release --features installer --bin esp-setup --bin mkinstaller --bin mkmsi
        if ($LASTEXITCODE -ne 0) {
            Fail "building the setup stub failed with exit code $LASTEXITCODE"
        }
    } finally {
        Pop-Location
    }
}

foreach ($binary in @($built, $stub, $packer, $msiPacker)) {
    if (-not (Test-Path -LiteralPath $binary -PathType Leaf)) {
        Fail "the build did not produce $binary"
    }
}

# --- Pack -------------------------------------------------------------------
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDir = (Resolve-Path -LiteralPath $OutDir).Path
$setup = Join-Path $OutDir "ESP-$version-windows-x64-setup.exe"

Say "packing ESP $version (windows-x64)"
& $packer `
    --stub $stub `
    --out $setup `
    --exe $built `
    --assets $assets `
    --version $version `
    --name 'ESP' `
    --publisher 'ESP contributors' `
    --homepage 'https://github.com/Markoutte/edit-split-preview' `
    --extra (Join-Path $root 'LICENSE') `
    --extra (Join-Path $root 'THIRD_PARTY.md')
if ($LASTEXITCODE -ne 0) {
    Fail "mkinstaller failed with exit code $LASTEXITCODE"
}

$artifact = Get-Item -LiteralPath $setup
$sizeMb = [math]::Round($artifact.Length / 1MB, 1)
Say "built $setup ($sizeMb MB)"

# --- Package the MSI --------------------------------------------------------
$msi = Join-Path $OutDir "ESP-$version-windows-x64.msi"
Say "packing the MSI for a per-user install"
& $msiPacker `
    --out $msi `
    --exe $built `
    --assets $assets `
    --version $version `
    --name 'ESP' `
    --manufacturer 'ESP contributors' `
    --extra (Join-Path $root 'LICENSE') `
    --extra (Join-Path $root 'THIRD_PARTY.md')
if ($LASTEXITCODE -ne 0) {
    Fail "mkmsi failed with exit code $LASTEXITCODE"
}

$msiSize = [math]::Round((Get-Item -LiteralPath $msi).Length / 1MB, 1)
Say "built $msi ($msiSize MB)"
Write-Host ''
Write-Host 'Run the setup executable to install ESP for the current user, or install silently with:'
Write-Host "  & '$setup' --silent"
Write-Host 'The MSI installs the same files per user, without administrator rights:'
Write-Host "  msiexec /i `"$msi`""
Write-Host 'Uninstall from Settings > Apps, the MSI with msiexec /x, or the uninstaller in the install folder.'
