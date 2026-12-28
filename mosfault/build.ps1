# build.ps1 — compile mosfault.sys (x64) with VS cl.exe + WDK libs.
# No vcvars needed: include/lib paths are explicit, kernel mode needs no CRT.
$ErrorActionPreference = 'Stop'

$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $vs) { throw "VS with VC tools not found" }
$msvc = Get-ChildItem "$vs\VC\Tools\MSVC" -Directory |
    Sort-Object Name -Descending | Select-Object -First 1
$tools = $msvc.FullName + '\bin\Hostx64\x64'
$wdk = 'C:\Program Files (x86)\Windows Kits\10'
$wver = (Get-ChildItem "$wdk\Include" -Directory | Sort-Object Name -Descending |
    Where-Object { $_.Name -like '10.*' } | Select-Object -First 1).Name
$inc = "$wdk\Include\$wver"
$lib = "$wdk\Lib\$wver\km\x64"

$cl  = "$tools\cl.exe"
$link = "$tools\link.exe"
Write-Output "VS=$vs MSVC=$($msvc.Name) WDK=$wver"

$out = Join-Path $PSScriptRoot 'build'
New-Item -ItemType Directory -Force $out | Out-Null

& $cl /nologo /c /Zp8 /Gy /W3 /WX- /O2 /Oi /kernel /GS- `
    /D_AMD64_ /DAMD64 /D_WIN64 /DWINNT=1 `
    "/DNTDDI_VERSION=0x0A00000C" "/DWINVER=0x0A00" `
    /I"$inc\shared" /I"$inc\km" /I"$inc\km\crt" `
    /Fo"$out\mosfault.obj" "$PSScriptRoot\mosfault.c"
if ($LASTEXITCODE -ne 0) { throw "cl failed: $LASTEXITCODE" }

& $link /nologo /DRIVER /SUBSYSTEM:NATIVE /NODEFAULTLIB /ENTRY:DriverEntry `
    /OUT:"$out\mosfault.sys" "$out\mosfault.obj" "$lib\ntoskrnl.lib" "$lib\hal.lib"
if ($LASTEXITCODE -ne 0) { throw "link failed: $LASTEXITCODE" }

Write-Output "OK $out\mosfault.sys $((Get-Item "$out\mosfault.sys").Length) bytes"
