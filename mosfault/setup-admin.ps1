# setup-admin.ps1 - one-shot elevated setup for mosfault.sys test loading.
# Run from an ADMIN PowerShell:  powershell -ExecutionPolicy Bypass -File mosfault\setup-admin.ps1
# The MOSLab server can also invoke it via a UAC prompt (core/mosfault.py run_setup).
#
# What it does:
#   1. Create a self-signed code-signing certificate (CN=moslab-mosfault-test).
#   2. Export the public cert to <sys dir>\mosfault-test.cer.
#   3. Install the cert into LocalMachine Root + TrustedPublisher stores
#      (kernel-mode drivers must chain to a trusted publisher).
#   4. Sign mosfault.sys with signtool from the WDK bin dir.
#   5. Enable test signing: bcdedit /set testsigning on  (reboot required).
#
# Safe to re-run: existing cert is reused, bcdedit is idempotent.
#
# Parameters:
#   -SysPath     driver to sign          (default <script dir>\build\mosfault.sys)
#   -ResultPath  JSON result file        (default none; used by the API channel)
param(
    [string]$SysPath,
    [string]$ResultPath
)

$ErrorActionPreference = 'Stop'

# --- 0. admin check ---------------------------------------------------------
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    ).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Error "This script must run elevated. Open an ADMIN PowerShell and re-run."
    exit 1
}

$log = New-Object System.Collections.Generic.List[string]
function Note($m) { Write-Output $m; $log.Add([string]$m) }

$root = $PSScriptRoot              # mosfault\ (dev) or resources dir (packaged)
if (-not $SysPath) { $SysPath = Join-Path $root 'build\mosfault.sys' }
$sys = $SysPath
$build = Split-Path $sys -Parent
if (-not (Test-Path $sys)) {
    if ($ResultPath) {
        [IO.File]::WriteAllText($ResultPath, '{"ok":false,"error":"sys_missing"}', [Text.Encoding]::UTF8)
    }
    Write-Error "mosfault.sys not found at $sys"
    exit 1
}
Note "driver: $sys"

# --- 1. self-signed code signing cert ---------------------------------------
$cn = 'CN=moslab-mosfault-test'
$cert = Get-ChildItem Cert:\LocalMachine\My |
    Where-Object { $_.Subject -eq $cn -and $_.HasPrivateKey } |
    Sort-Object NotAfter -Descending | Select-Object -First 1
if (-not $cert) {
    Note "creating self-signed code signing cert ($cn) ..."
    $cert = New-SelfSignedCertificate -Subject $cn -Type CodeSigningCert `
        -KeyUsage DigitalSignature, KeyEncipherment `
        -KeyAlgorithm RSA -KeyLength 2048 `
        -NotAfter (Get-Date).AddYears(3) `
        -CertStoreLocation Cert:\LocalMachine\My
} else {
    Note "reusing existing cert: $($cert.Thumbprint)"
}

# --- 2. export public cert ---------------------------------------------------
New-Item -ItemType Directory -Force $build | Out-Null
$cerPath = Join-Path $build 'mosfault-test.cer'
[IO.File]::WriteAllBytes($cerPath, $cert.Export('Cert'))

# --- 3. trust stores ---------------------------------------------------------
# Root: chain anchor. TrustedPublisher: kernel-mode driver signing requirement.
$storesOk = $true
foreach ($store in 'Root', 'TrustedPublisher') {
    $present = Get-ChildItem "Cert:\LocalMachine\$store" |
        Where-Object Thumbprint -eq $cert.Thumbprint
    if (-not $present) {
        Note "adding cert to LocalMachine\$store ..."
        $null = Import-Certificate -FilePath $cerPath `
            -CertStoreLocation "Cert:\LocalMachine\$store"
    } else {
        Note "LocalMachine\$store already trusts $($cert.Thumbprint)"
    }
    if (-not (Get-ChildItem "Cert:\LocalMachine\$store" |
            Where-Object Thumbprint -eq $cert.Thumbprint)) { $storesOk = $false }
}

# --- 4. sign the driver ------------------------------------------------------
# /sm: search the machine store -- the cert was created in LocalMachine\My,
# signtool defaults to the current-user store and would miss it.
$signedOk = $false
$signtool = Get-ChildItem 'C:\Program Files (x86)\Windows Kits\10\bin' -Recurse `
    -Filter signtool.exe -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -like '*\x64\signtool.exe' } |
    Sort-Object FullName -Descending | Select-Object -First 1
if (-not $signtool) {
    Note "signtool.exe not found under Windows Kits\10\bin"
} else {
    Note "signing with $($signtool.FullName) ..."
    & $signtool.FullName sign /fd SHA256 /a /sm /n $cn $sys 2>&1 | ForEach-Object { Note $_ }
    if ($LASTEXITCODE -eq 0) {
        $signedOk = $true
        $verify = & $signtool.FullName verify /pa $sys 2>&1
        $verify | ForEach-Object { Note $_ }
    } else {
        Note "signtool sign failed: $LASTEXITCODE"
    }
}

# --- 5. test signing ---------------------------------------------------------
$tsOk = $false
$ts = bcdedit /enum '{current}' | Select-String 'testsigning\s+Yes'
if ($ts) {
    Note "testsigning already on."
    $tsOk = $true
} else {
    Note "enabling test signing (bcdedit /set testsigning on) ..."
    bcdedit /set testsigning on
    if ($LASTEXITCODE -eq 0) {
        $tsOk = $true
        Note "reboot required before the driver can load."
    } else {
        Note "bcdedit failed: $LASTEXITCODE"
    }
}

$ok = $storesOk -and $signedOk -and $tsOk
Note "=== setup complete, ok=$ok (reboot before loading unless testsigning was on) ==="

if ($ResultPath) {
    $result = [ordered]@{ ok = $ok; storesOk = $storesOk; signedOk = $signedOk;
        testsigningOk = $tsOk; log = $log; finished = (Get-Date -Format o) }
    $json = $result | ConvertTo-Json -Depth 3
    [IO.File]::WriteAllText($ResultPath, $json, [Text.Encoding]::UTF8)
}
exit 0
