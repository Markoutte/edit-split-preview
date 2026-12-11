# Install ESP for the current Windows user.
#
# Builds the release binary, copies it with the web assets to a per-user folder,
# creates a Start Menu shortcut and registers ESP in "Open with" for Markdown,
# CSV, todo.txt and Graphviz files. No administrator rights are required.
#
#   .\install.ps1
#   .\install.ps1 -Prefix "D:\Apps\ESP"
#   .\install.ps1 -NoBuild        # reuse target\release\esp.exe
#   .\install.ps1 -SetDefault      # also become the default handler

param(
    [string]$Prefix = "",
    [switch]$NoBuild,
    [switch]$SetDefault
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
if (-not $Prefix) { $Prefix = Join-Path $env:LOCALAPPDATA 'Programs\ESP' }
$Prefix = [System.IO.Path]::GetFullPath($Prefix)
$exe = Join-Path $Prefix 'esp.exe'
$assets = Join-Path $Prefix 'assets'

Write-Host "ESP installer"
Write-Host "  install folder: $Prefix"

# --- WebView2 runtime check -------------------------------------------------
$runtime = Get-ItemProperty 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}' -ErrorAction SilentlyContinue
if (-not $runtime) {
    $runtime = Get-ItemProperty 'HKCU:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}' -ErrorAction SilentlyContinue
}
if (-not $runtime) {
    Write-Warning 'The Microsoft Edge WebView2 Runtime was not found. ESP needs it to render documents.'
    Write-Warning 'Install it from https://go.microsoft.com/fwlink/p/?LinkId=2124703 and run the installer again.'
}

# --- Build ------------------------------------------------------------------
if (-not $NoBuild) {
    $cargo = Get-Command cargo -ErrorAction SilentlyContinue
    if (-not $cargo) {
        $candidate = Join-Path $env:USERPROFILE '.cargo\bin\cargo.exe'
        if (Test-Path $candidate) { $cargo = $candidate } else {
            throw 'cargo was not found. Install Rust from https://rustup.rs first.'
        }
    }
    Write-Host '  building release binary...'
    Push-Location $root
    try {
        & $cargo build --release
        if ($LASTEXITCODE -ne 0) { throw "cargo build failed with exit code $LASTEXITCODE" }
    } finally {
        Pop-Location
    }
}

$built = Join-Path $root 'target\release\esp.exe'
if (-not (Test-Path $built)) { throw "The release binary was not found at $built." }

# --- Copy files -------------------------------------------------------------
New-Item -ItemType Directory -Force -Path $Prefix | Out-Null
Copy-Item $built $exe -Force
Remove-Item (Join-Path $Prefix 'mdview.exe') -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $assets | Out-Null
Copy-Item (Join-Path $root 'assets\*') $assets -Recurse -Force
Copy-Item (Join-Path $root 'uninstall.ps1') $Prefix -Force
Write-Host "  installed $exe"

# --- Start Menu shortcut ----------------------------------------------------
$programs = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
$shortcutPath = Join-Path $programs 'ESP.lnk'
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $exe
$shortcut.WorkingDirectory = $Prefix
$shortcut.IconLocation = "$exe,0"
$shortcut.Description = 'Read and edit Markdown, CSV, todo.txt and Graphviz DOT'
$shortcut.Save()
Write-Host "  shortcut: $shortcutPath"

# --- File associations (per user) -------------------------------------------
$classes = 'HKCU:\Software\Classes'
$progIds = @{
    'ESP.mdview.markdown' = @('Markdown document', @('.md', '.markdown', '.mdown', '.mkd', '.mdx'))
    'ESP.mdview.csv'      = @('CSV table', @('.csv', '.tsv', '.tab'))
    'ESP.mdview.todo'     = @('Todo.txt task list', @('.todotxt', '.todo'))
    'ESP.mdview.dot'      = @('Graphviz DOT graph', @('.dot', '.gv'))
}

foreach ($progId in $progIds.Keys) {
    $description, $extensions = $progIds[$progId]
    $base = Join-Path $classes $progId
    New-Item -Path (Join-Path $base 'DefaultIcon') -Force | Out-Null
    New-Item -Path (Join-Path $base 'shell\open\command') -Force | Out-Null
    Set-ItemProperty -Path $base -Name '(Default)' -Value $description
    Set-ItemProperty -Path (Join-Path $base 'DefaultIcon') -Name '(Default)' -Value "$exe,0"
    Set-ItemProperty -Path (Join-Path $base 'shell\open\command') -Name '(Default)' -Value "`"$exe`" `"%1`""

    foreach ($extension in $extensions) {
        $openWith = Join-Path $classes "$extension\OpenWithProgids"
        New-Item -Path $openWith -Force | Out-Null
        New-ItemProperty -Path $openWith -Name $progId -PropertyType None -Value ([byte[]]@()) -Force | Out-Null
        if ($SetDefault) {
            New-Item -Path (Join-Path $classes $extension) -Force | Out-Null
            Set-ItemProperty -Path (Join-Path $classes $extension) -Name '(Default)' -Value $progId
        }
    }
}

# List ESP in the "Open with" menu for any file, including exact names such as
# todo.txt that have no dedicated extension.
$app = Join-Path $classes 'Applications\esp.exe'
New-Item -Path (Join-Path $app 'shell\open\command') -Force | Out-Null
New-Item -Path (Join-Path $app 'SupportedTypes') -Force | Out-Null
Set-ItemProperty -Path $app -Name 'FriendlyAppName' -Value 'ESP'
Remove-Item (Join-Path $classes 'Applications\mdview.exe') -Recurse -Force -ErrorAction SilentlyContinue
Set-ItemProperty -Path (Join-Path $app 'shell\open\command') -Name '(Default)' -Value "`"$exe`" `"%1`""
foreach ($extension in @('.md', '.markdown', '.csv', '.tsv', '.tab', '.dot', '.gv', '.todotxt', '.todo', '.txt')) {
    New-ItemProperty -Path (Join-Path $app 'SupportedTypes') -Name $extension -PropertyType None -Value ([byte[]]@()) -Force | Out-Null
}

Write-Host ''
Write-Host 'ESP is installed. Open it from the Start Menu, or run:'
Write-Host "  & '$exe' `"$root\examples\demo.md`""
Write-Host ''
Write-Host 'Uninstall with:'
Write-Host "  & '$Prefix\uninstall.ps1'"
if (-not $SetDefault) {
    Write-Host ''
    Write-Host 'ESP is listed under "Open with". To make it the default for Markdown'
    Write-Host 'and CSV files, run:  .\install.ps1 -NoBuild -SetDefault'
}
