; Inno Setup script for the ESP Windows installer.
;
; Built by dist/build-windows.ps1, which passes AppVersion, SourceDir,
; SourceExe and OutputDir on the ISCC command line. Requires Inno Setup 6.3+.
;
; The installer is per-user by default (no administrator rights), but the
; privileges dialog lets an administrator install for all users. It installs
; the executable and web assets, adds a Start Menu shortcut, registers ESP
; under "Open with" for Markdown, CSV/TSV, todo.txt and Graphviz files, and
; warns when the WebView2 runtime is missing.

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef SourceDir
  #define SourceDir "..\.."
#endif
#ifndef SourceExe
  #define SourceExe "..\..\target\release\esp.exe"
#endif
#ifndef OutputDir
  #define OutputDir "..\..\dist"
#endif

#define AppName "ESP"
#define AppPublisher "ESP contributors"
#define AppExeName "esp.exe"

[Setup]
AppId={{B6D2E4A1-7C3F-4E8A-9B5D-2F1C8A6E4D70}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
AppCopyright=MIT licensed
DefaultDirName={autopf}\ESP
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
AllowNoIcons=yes
LicenseFile={#SourceDir}\LICENSE
SetupIconFile={#SourceDir}\assets\icon.ico
UninstallDisplayIcon={app}\{#AppExeName}
UninstallDisplayName={#AppName}
OutputDir={#OutputDir}
OutputBaseFilename=ESP-{#AppVersion}-windows-x64-setup
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
ChangesAssociations=yes
CloseApplications=yes
RestartApplications=no
UsePreviousAppDir=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "{#SourceExe}"; DestDir: "{app}"; DestName: "{#AppExeName}"; Flags: ignoreversion
Source: "{#SourceDir}\assets\*"; DestDir: "{app}\assets"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#SourceDir}\LICENSE"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\THIRD_PARTY.md"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\{#AppName}"; Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"; Tasks: desktopicon

[Registry]
; --- Markdown ---------------------------------------------------------------
Root: HKA; Subkey: "Software\Classes\ESP.mdview.markdown"; ValueType: string; ValueName: ""; ValueData: "Markdown document"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\ESP.mdview.markdown\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\{#AppExeName},0"
Root: HKA; Subkey: "Software\Classes\ESP.mdview.markdown\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\{#AppExeName}"" ""%1"""
Root: HKA; Subkey: "Software\Classes\.md\OpenWithProgids"; ValueType: none; ValueName: "ESP.mdview.markdown"; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\.markdown\OpenWithProgids"; ValueType: none; ValueName: "ESP.mdview.markdown"; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\.mdown\OpenWithProgids"; ValueType: none; ValueName: "ESP.mdview.markdown"; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\.mkd\OpenWithProgids"; ValueType: none; ValueName: "ESP.mdview.markdown"; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\.mdx\OpenWithProgids"; ValueType: none; ValueName: "ESP.mdview.markdown"; Flags: uninsdeletevalue

; --- CSV / TSV --------------------------------------------------------------
Root: HKA; Subkey: "Software\Classes\ESP.mdview.csv"; ValueType: string; ValueName: ""; ValueData: "CSV table"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\ESP.mdview.csv\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\{#AppExeName},0"
Root: HKA; Subkey: "Software\Classes\ESP.mdview.csv\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\{#AppExeName}"" ""%1"""
Root: HKA; Subkey: "Software\Classes\.csv\OpenWithProgids"; ValueType: none; ValueName: "ESP.mdview.csv"; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\.tsv\OpenWithProgids"; ValueType: none; ValueName: "ESP.mdview.csv"; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\.tab\OpenWithProgids"; ValueType: none; ValueName: "ESP.mdview.csv"; Flags: uninsdeletevalue

; --- todo.txt ---------------------------------------------------------------
Root: HKA; Subkey: "Software\Classes\ESP.mdview.todo"; ValueType: string; ValueName: ""; ValueData: "Todo.txt task list"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\ESP.mdview.todo\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\{#AppExeName},0"
Root: HKA; Subkey: "Software\Classes\ESP.mdview.todo\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\{#AppExeName}"" ""%1"""
Root: HKA; Subkey: "Software\Classes\.todotxt\OpenWithProgids"; ValueType: none; ValueName: "ESP.mdview.todo"; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\.todo\OpenWithProgids"; ValueType: none; ValueName: "ESP.mdview.todo"; Flags: uninsdeletevalue

; --- Graphviz ---------------------------------------------------------------
Root: HKA; Subkey: "Software\Classes\ESP.mdview.dot"; ValueType: string; ValueName: ""; ValueData: "Graphviz DOT graph"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\ESP.mdview.dot\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\{#AppExeName},0"
Root: HKA; Subkey: "Software\Classes\ESP.mdview.dot\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\{#AppExeName}"" ""%1"""
Root: HKA; Subkey: "Software\Classes\.dot\OpenWithProgids"; ValueType: none; ValueName: "ESP.mdview.dot"; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\.gv\OpenWithProgids"; ValueType: none; ValueName: "ESP.mdview.dot"; Flags: uninsdeletevalue

; --- "Open with" entry for any file ----------------------------------------
Root: HKA; Subkey: "Software\Classes\Applications\esp.exe"; ValueType: string; ValueName: "FriendlyAppName"; ValueData: "ESP"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\Applications\esp.exe\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\{#AppExeName}"" ""%1"""
Root: HKA; Subkey: "Software\Classes\Applications\esp.exe\SupportedTypes"; ValueType: none; ValueName: ".md"; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\Applications\esp.exe\SupportedTypes"; ValueType: none; ValueName: ".markdown"; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\Applications\esp.exe\SupportedTypes"; ValueType: none; ValueName: ".csv"; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\Applications\esp.exe\SupportedTypes"; ValueType: none; ValueName: ".tsv"; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\Applications\esp.exe\SupportedTypes"; ValueType: none; ValueName: ".tab"; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\Applications\esp.exe\SupportedTypes"; ValueType: none; ValueName: ".dot"; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\Applications\esp.exe\SupportedTypes"; ValueType: none; ValueName: ".gv"; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\Applications\esp.exe\SupportedTypes"; ValueType: none; ValueName: ".todotxt"; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\Applications\esp.exe\SupportedTypes"; ValueType: none; ValueName: ".todo"; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\Applications\esp.exe\SupportedTypes"; ValueType: none; ValueName: ".txt"; Flags: uninsdeletevalue

; --- Command-line launches --------------------------------------------------
Root: HKA; Subkey: "Software\Microsoft\Windows\CurrentVersion\App Paths\esp.exe"; ValueType: string; ValueName: ""; ValueData: "{app}\{#AppExeName}"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Microsoft\Windows\CurrentVersion\App Paths\esp.exe"; ValueType: string; ValueName: "Path"; ValueData: "{app}"; Flags: uninsdeletevalue

[Run]
Filename: "{app}\{#AppExeName}"; Description: "Launch {#AppName}"; Flags: nowait postinstall skipifsilent

[Code]
const
  WebView2Client = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';

function WebView2RuntimeMissing: Boolean;
begin
  Result :=
    (not RegKeyExists(HKLM64, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\' + WebView2Client)) and
    (not RegKeyExists(HKLM32, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\' + WebView2Client)) and
    (not RegKeyExists(HKCU, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\' + WebView2Client));
end;

function InitializeSetup: Boolean;
begin
  Result := True;
  if WebView2RuntimeMissing then
    MsgBox('Microsoft Edge WebView2 Runtime was not found.' + #13#10 + #13#10 +
           'ESP needs it to render documents. Windows 11 and most Windows 10 ' +
           'installs already include it. You can install it from:' + #13#10 +
           'https://go.microsoft.com/fwlink/p/?LinkId=2124703',
           mbInformation, MB_OK);
end;
