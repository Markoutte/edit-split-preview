# Build the ESP Windows installer (.exe) with Inno Setup.
#
# Run from Windows PowerShell:
#   .\dist\build-windows.ps1
#   .\dist\build-windows.ps1 -NoBuild          # reuse target\release\esp.exe
#   .\dist\build-windows.ps1 -OutDir D:\drop
#
# Requires:
#   - Rust + Visual Studio Build Tools (Desktop development with C++)
#   - Inno Setup 6.3 or newer (ISCC.exe); winget install JRSoftware.InnoSetup
#
# Output: ESP-<version>-windows-x64-setup.exe
[CmdletBinding()]
param(
    [string]$OutDir = $PSScriptRoot,
    [switch]$NoBuild
)

$ErrorActionPreference = 'Stop'
$dist = $PSScriptRoot
$root = Split-Path -Parent $dist
$iss = Join-Path $dist 'windows\esp.iss'

function Fail([string]$Message) {
    [Console]::Error.WriteLine("error: $Message")
    exit 1
}

function Say([string]$Message) {
    Write-Host "==> $Message"
}

$cargoToml = Get-Content -LiteralPath (Join-Path $root 'Cargo.toml') -Raw
if ($cargoToml -notmatch '(?m)^\s*version\s*=\s*"([^"]+)"') {
    Fail 'could not read the version from Cargo.toml'
}
$version = $Matches[1]

$built = Join-Path $root 'target\release\esp.exe'

if (-not $NoBuild) {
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
    $cargoExe = if ($cargo -is [System.Management.Automation.ApplicationInfo]) {
        $cargo.Source
    } else {
        [string]$cargo
    }

    Say 'cargo build --release'
    Push-Location $root
    try {
        & $cargoExe build --release
        if ($LASTEXITCODE -ne 0) {
            Fail "cargo build failed with exit code $LASTEXITCODE"
        }
    } finally {
        Pop-Location
    }
} else {
    Say 'reusing the existing release binary (-NoBuild)'
}

if (-not (Test-Path -LiteralPath $built)) {
    Fail "the release binary was not found at $built"
}

$iscc = $null
$isccCommand = Get-Command ISCC.exe -ErrorAction SilentlyContinue
if ($isccCommand) {
    $iscc = $isccCommand.Source
}
if (-not $iscc) {
    $candidates = @()
    if (${env:ProgramFiles(x86)}) {
        $candidates += Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe'
    }
    if ($env:ProgramFiles) {
        $candidates += Join-Path $env:ProgramFiles 'Inno Setup 6\ISCC.exe'
    }
    if ($env:LOCALAPPDATA) {
        $candidates += Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe'
    }
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate) {
            $iscc = $candidate
            break
        }
    }
}
if (-not $iscc) {
    Fail 'Inno Setup 6.3+ (ISCC.exe) was not found. Install it with: winget install --id JRSoftware.InnoSetup -e'
}
if (-not (Test-Path -LiteralPath $iss)) {
    Fail "the Inno Setup script was not found at $iss"
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDir = (Resolve-Path -LiteralPath $OutDir).Path

Say "building ESP $version with Inno Setup"
& $iscc `
    "/DAppVersion=$version" `
    "/DSourceDir=$root" `
    "/DSourceExe=$built" `
    "/DOutputDir=$OutDir" `
    $iss
if ($LASTEXITCODE -ne 0) {
    Fail "Inno Setup failed with exit code $LASTEXITCODE"
}

$artifact = Join-Path $OutDir "ESP-$version-windows-x64-setup.exe"
if (-not (Test-Path -LiteralPath $artifact)) {
    Fail "Inno Setup finished but $artifact was not produced"
}

$sizeMb = [math]::Round((Get-Item -LiteralPath $artifact).Length / 1MB, 1)
Say "built $artifact ($sizeMb MB)"
