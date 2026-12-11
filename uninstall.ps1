# Remove ESP installed by install.ps1 for the current user.
#
#   .\uninstall.ps1
#   .\uninstall.ps1 -Prefix "D:\Apps\ESP"

param(
    [string]$Prefix = ""
)

$ErrorActionPreference = 'Stop'
if (-not $Prefix) { $Prefix = Join-Path $env:LOCALAPPDATA 'Programs\ESP' }
$Prefix = [System.IO.Path]::GetFullPath($Prefix)
$exe = Join-Path $Prefix 'esp.exe'

Write-Host "ESP uninstaller"
Write-Host "  install folder: $Prefix"

# Start Menu shortcut
$shortcut = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\ESP.lnk'
if (Test-Path $shortcut) {
    Remove-Item $shortcut -Force
    Write-Host "  removed $shortcut"
}

# File associations registered by the installer
$classes = 'HKCU:\Software\Classes'
foreach ($progId in @('ESP.mdview.markdown', 'ESP.mdview.csv', 'ESP.mdview.todo', 'ESP.mdview.dot')) {
    $key = Join-Path $classes $progId
    if (Test-Path $key) {
        Remove-Item $key -Recurse -Force
        Write-Host "  removed $key"
    }
}
foreach ($extension in @('.md', '.markdown', '.mdown', '.mkd', '.mdx', '.csv', '.tsv', '.tab', '.todotxt', '.todo', '.dot', '.gv')) {
    $openWith = Join-Path $classes "$extension\OpenWithProgids"
    if (Test-Path $openWith) {
        foreach ($progId in @('ESP.mdview.markdown', 'ESP.mdview.csv', 'ESP.mdview.todo', 'ESP.mdview.dot')) {
            Remove-ItemProperty -Path $openWith -Name $progId -ErrorAction SilentlyContinue
        }
    }
    # Only clear a default that points at one of our ProgIDs.
    $extensionKey = Join-Path $classes $extension
    if (Test-Path $extensionKey) {
        $current = (Get-ItemProperty -Path $extensionKey -Name '(Default)' -ErrorAction SilentlyContinue).'(default)'
        if ($current -like 'ESP.mdview.*') {
            Remove-ItemProperty -Path $extensionKey -Name '(Default)' -ErrorAction SilentlyContinue
        }
    }
}

foreach ($appName in @('esp.exe', 'mdview.exe')) {
    $app = Join-Path $classes (Join-Path 'Applications' $appName)
    if (Test-Path $app) {
        Remove-Item $app -Recurse -Force
        Write-Host "  removed $app"
    }
}

# Program files
if (Test-Path $Prefix) {
    $resolved = (Resolve-Path $Prefix).Path
    if ($resolved -eq [System.IO.Path]::GetFullPath($Prefix)) {
        Remove-Item $resolved -Recurse -Force
        Write-Host "  removed $resolved"
    } else {
        throw "Refusing to remove unexpected path: $resolved"
    }
}

Write-Host ''
Write-Host 'ESP was removed. Your documents and the WebView2 data folder were left untouched.'
