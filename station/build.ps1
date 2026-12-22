# Builds the PVMS Station desktop app with the C# compiler that ships inside
# Windows (.NET Framework 4.8): no SDK, no packages, nothing to install on the
# packing PCs.
#
#   .\build.ps1 -Test                      compile and run the tests
#   .\build.ps1 -Installer                 also build the Windows installer
#
# Server settings come from the same variables the web build uses:
# VITE_API_URL, VITE_FIREBASE_API_KEY, VITE_FIREBASE_STORAGE_BUCKET,
# VITE_FIREBASE_PROJECT_ID (or pass -Config path\to\config.json).
[CmdletBinding()]
param(
    [string]$Version,
    [string]$Config,
    [string]$Out,
    [switch]$Test,
    [switch]$TestHooks,
    [switch]$Installer
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
if (-not $Version) { $Version = (Get-Content (Join-Path $root 'VERSION') -Raw).Trim() }
if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "Version must look like 1.2.3, got '$Version'." }
if (-not $Out) { $Out = Join-Path $root 'out' }

$framework = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$csc = Join-Path $framework 'csc.exe'
if (-not (Test-Path $csc)) { throw '.NET Framework 4.8 compiler not found.' }
$wpf = Join-Path $framework 'WPF'
$references = @('System.dll', 'System.Core.dll', 'System.Web.Extensions.dll', 'System.Net.Http.dll',
    'System.Security.dll', 'System.Drawing.dll', 'System.Xml.dll', 'System.Windows.Forms.dll', 'System.Xaml.dll') |
    ForEach-Object { "/reference:$(Join-Path $framework $_)" }
$references += @('PresentationCore.dll', 'PresentationFramework.dll', 'WindowsBase.dll') |
    ForEach-Object { "/reference:$(Join-Path $wpf $_)" }

New-Item -ItemType Directory -Force $Out | Out-Null
$generated = Join-Path $Out 'obj'
New-Item -ItemType Directory -Force $generated | Out-Null
$info = Join-Path $generated 'AssemblyInfo.cs'
@"
using System.Reflection;
using System.Runtime.Versioning;
[assembly: AssemblyTitle("PVMS Station")]
[assembly: AssemblyProduct("PVMS Station")]
[assembly: AssemblyCompany("PVMS")]
[assembly: AssemblyVersion("$Version.0")]
[assembly: AssemblyFileVersion("$Version.0")]
[assembly: AssemblyInformationalVersion("$Version")]
[assembly: TargetFramework(".NETFramework,Version=v4.8")]
"@ | Set-Content -Path $info -Encoding utf8

$common = @('/nologo', '/unsafe', '/optimize+', '/warn:4', '/warnaserror+', '/platform:x64', '/utf8output', '/codepage:65001')
$library = @(Get-ChildItem (Join-Path $root 'src\Core'), (Join-Path $root 'src\Media') -Filter *.cs | ForEach-Object FullName)

function Invoke-Compiler([string[]]$arguments) {
    & $csc @arguments
    if ($LASTEXITCODE -ne 0) { throw 'Compilation failed.' }
}

if ($Test) {
    $testExe = Join-Path $generated 'tests.exe'
    Invoke-Compiler ($common + $references + @('/target:exe', "/out:$testExe") + $library + @((Join-Path $root 'tests\Tests.cs'), $info))
    & $testExe $generated
    if ($LASTEXITCODE -ne 0) { throw 'Tests failed.' }
}

$appSources = @(Get-ChildItem (Join-Path $root 'src\App') -Filter *.cs -ErrorAction SilentlyContinue | ForEach-Object FullName)
if ($appSources.Count -gt 0) {
    $exe = Join-Path $Out 'PVMS Station.exe'
    $arguments = $common + $references + @('/target:winexe', "/out:$exe",
        "/win32manifest:$(Join-Path $root 'app.manifest')")
    $icon = Join-Path $root '..\client\build\icon.ico'
    if (Test-Path $icon) { $arguments += "/win32icon:$icon" }
    Get-ChildItem (Join-Path $root 'src\App') -Filter *.xaml | ForEach-Object { $arguments += "/resource:$($_.FullName),$($_.Name)" }
    if ($TestHooks) { $arguments += '/define:TESTHOOKS' }
    Invoke-Compiler ($arguments + $library + $appSources + @($info))
    Copy-Item (Join-Path $root 'app.config') "$exe.config" -Force

    $target = Join-Path $Out 'config.json'
    if ($Config) {
        Copy-Item $Config $target -Force
    }
    elseif ($env:VITE_API_URL -and $env:VITE_FIREBASE_API_KEY) {
        [ordered]@{
            apiUrl         = $env:VITE_API_URL.TrimEnd('/')
            firebaseApiKey = $env:VITE_FIREBASE_API_KEY
            storageBucket  = $env:VITE_FIREBASE_STORAGE_BUCKET
            projectId      = $env:VITE_FIREBASE_PROJECT_ID
        } | ConvertTo-Json | Set-Content -Path $target -Encoding utf8
    }
    elseif (Test-Path $target) {
        Remove-Item $target
    }
    Write-Host "Built $exe $Version"
}

if ($Installer) {
    if ($TestHooks) { throw 'A build with test hooks must never be packaged.' }
    if (-not (Test-Path (Join-Path $Out 'config.json'))) { throw 'No config.json: set the VITE_* variables or pass -Config.' }
    $makensis = (Get-Command makensis.exe -ErrorAction SilentlyContinue).Source
    if (-not $makensis) {
        $cache = Join-Path $env:LOCALAPPDATA 'electron-builder\Cache\nsis'
        $makensis = Get-ChildItem $cache -Recurse -Filter makensis.exe -ErrorAction SilentlyContinue |
            Sort-Object { $_.DirectoryName -like '*Bin' } | Select-Object -First 1 -ExpandProperty FullName
    }
    if (-not $makensis) { throw 'makensis.exe not found. Install NSIS 3.' }
    $setup = Join-Path $Out "PVMS-Station-Setup-$Version.exe"
    & $makensis /V2 "/DVERSION=$Version" "/DSOURCE=$Out" "/DOUTFILE=$setup" (Join-Path $root 'installer.nsi')
    if ($LASTEXITCODE -ne 0) { throw 'Installer build failed.' }
    $hash = (Get-FileHash $setup -Algorithm SHA256).Hash.ToLowerInvariant()
    # Published next to the installer; installed apps read it to update.
    [ordered]@{ version = $Version; file = "PVMS-Station-Setup-$Version.exe"; sha256 = $hash } |
        ConvertTo-Json | Set-Content -Path (Join-Path $Out 'station-latest.json') -Encoding ascii
    Write-Host "Installer $setup"
}
