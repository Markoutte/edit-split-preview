<#
.SYNOPSIS
    Build ESP and package it as a Windows installer (.msi).

.DESCRIPTION
    Compiles the release binary and the MSI builder in this repository
    (src/bin/mkmsi), then writes ESP-<version>-windows-x64.msi into dist/ (or
    -OutDir). No MSI authoring toolkit takes part: the database is written
    through the Windows Installer API and the payload cabinet is written by the
    same builder.

    The package installs per user, without administrator rights, into
    %LOCALAPPDATA%\Programs\ESP. It carries its own wizard: choose the install
    folder, or, when ESP is already installed, repair or remove it. Windows
    Installer creates and removes the files, the Start Menu shortcut and the
    "Open with" entries itself, so the package needs no uninstaller of its own.

.PARAMETER OutDir
    Directory for the finished installer. Defaults to dist/.

.PARAMETER NoBuild
    Reuse target\release\esp.exe and mkmsi.exe instead of running cargo.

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
    Fail 'the Windows installer must be built on Windows'
}

# Version precedence: ESP_VERSION, then the VERSION file, then Cargo.toml.
$version = $env:ESP_VERSION
$versionFile = Join-Path $root 'VERSION'
if (-not $version -and (Test-Path -LiteralPath $versionFile)) {
    $version = (Get-Content -LiteralPath $versionFile -Raw).Trim()
}
if (-not $version) {
    $cargoToml = Get-Content -LiteralPath (Join-Path $root 'Cargo.toml') -Raw
    if ($cargoToml -match '(?m)^version\s*=\s*"([^"]+)"') { $version = $Matches[1] }
}
if ($version) { $version = $version.TrimStart('v') }
if (-not $version) {
    Fail 'could not determine the version (ESP_VERSION, VERSION or Cargo.toml)'
}

$target = Join-Path $root 'target\release'
$built = Join-Path $target 'esp.exe'
$packer = Join-Path $target 'mkmsi.exe'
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

        Say 'cargo build --release --features installer (MSI builder)'
        & $cargoExe build --release --features installer --bin mkmsi
        if ($LASTEXITCODE -ne 0) {
            Fail "building the MSI builder failed with exit code $LASTEXITCODE"
        }
    } finally {
        Pop-Location
    }
}

foreach ($binary in @($built, $packer)) {
    if (-not (Test-Path -LiteralPath $binary -PathType Leaf)) {
        Fail "the build did not produce $binary"
    }
}

# --- Pack -------------------------------------------------------------------
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDir = (Resolve-Path -LiteralPath $OutDir).Path
$msi = Join-Path $OutDir "ESP-$version-windows-x64.msi"

Say "packing ESP $version (windows-x64)"
& $packer `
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

$sizeMb = [math]::Round((Get-Item -LiteralPath $msi).Length / 1MB, 1)
Say "built $msi ($sizeMb MB)"
Write-Host ''
Write-Host 'Install it by double-clicking, or from a command line:'
Write-Host "  msiexec /i `"$msi`""
Write-Host 'No administrator rights are needed: ESP goes to %LOCALAPPDATA%\Programs\ESP.'
Write-Host 'Running the same package again offers to repair or remove ESP.'
Write-Host 'Uninstall with:'
Write-Host "  msiexec /x `"$msi`""
