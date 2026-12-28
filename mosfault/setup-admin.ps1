# setup-admin.ps1 - one-shot elevated setup for mosfault.sys test loading.
# Run from an ADMIN PowerShell:  powershell -ExecutionPolicy Bypass -File mosfault\setup-admin.ps1
#
# What it does:
#   1. Create a self-signed code-signing certificate (CN=moslab-mosfault-test).
#   2. Export the public cert to mosfault\build\mosfault-test.cer.
#   3. Install the cert into LocalMachine Root + TrustedPublisher stores
#      (kernel-mode drivers must chain to a trusted publisher).
#   4. Sign mosfault\build\mosfault.sys with signtool from the WDK bin dir.
#   5. Enable test signing: bcdedit /set testsigning on  (reboot required).
#
# Safe to re-run: existing cert is reused, bcdedit is idempotent.

$ErrorActionPreference = 'Stop'

# --- 0. admin check ---------------------------------------------------------
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    ).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Error "This script must run elevated. Open an ADMIN PowerShell and re-run."
    exit 1
}

$root = $PSScriptRoot              # mosfault\
$build = Join-Path $root 'build'
$sys = Join-Path $build 'mosfault.sys'
if (-not (Test-Path $sys)) {
    Write-Error "mosfault.sys not found at $sys - run build.ps1 first."
    exit 1
}

# --- 1. self-signed code signing cert ---------------------------------------
$cn = 'CN=moslab-mosfault-test'
$cert = Get-ChildItem Cert:\LocalMachine\My |
    Where-Object { $_.Subject -eq $cn -and $_.HasPrivateKey } |
    Sort-Object NotAfter -Descending | Select-Object -First 1
if (-not $cert) {
    Write-Output "Creating self-signed code signing cert ($cn) ..."
    $cert = New-SelfSignedCertificate -Subject $cn -Type CodeSigningCert `
        -KeyUsage DigitalSignature, KeyEncipherment `
        -KeyAlgorithm RSA -KeyLength 2048 `
        -NotAfter (Get-Date).AddYears(3) `
        -CertStoreLocation Cert:\LocalMachine\My
} else {
    Write-Output "Reusing existing cert: $($cert.Thumbprint)"
}

# --- 2. export public cert ---------------------------------------------------
New-Item -ItemType Directory -Force $build | Out-Null
$cerPath = Join-Path $build 'mosfault-test.cer'
[IO.File]::WriteAllBytes($cerPath, $cert.Export('Cert'))

# --- 3. trust stores ---------------------------------------------------------
# Root: chain anchor. TrustedPublisher: kernel-mode driver signing requirement.
foreach ($store in 'Root', 'TrustedPublisher') {
    $present = Get-ChildItem "Cert:\LocalMachine\$store" |
        Where-Object Thumbprint -eq $cert.Thumbprint
    if (-not $present) {
        Write-Output "Adding cert to LocalMachine\$store ..."
        $null = Import-Certificate -FilePath $cerPath `
            -CertStoreLocation "Cert:\LocalMachine\$store"
    } else {
        Write-Output "LocalMachine\$store already trusts $($cert.Thumbprint)"
    }
}

# --- 4. sign the driver ------------------------------------------------------
$signtool = Get-ChildItem 'C:\Program Files (x86)\Windows Kits\10\bin' -Recurse `
    -Filter signtool.exe -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -like '*\x64\signtool.exe' } |
    Sort-Object FullName -Descending | Select-Object -First 1
if (-not $signtool) {
    Write-Warning "signtool.exe not found under Windows Kits\10\bin - sign manually later."
} else {
    Write-Output "Signing with $($signtool.FullName) ..."
    & $signtool.FullName sign /fd SHA256 /a /n $cn $sys
    if ($LASTEXITCODE -ne 0) { throw "signtool failed: $LASTEXITCODE" }
    Write-Output "Verify:"
    & $signtool.FullName verify /pa $sys
}

# --- 5. test signing ---------------------------------------------------------
$ts = bcdedit /enum '{current}' | Select-String 'testsigning\s+Yes'
if ($ts) {
    Write-Output "testsigning already on."
} else {
    Write-Output "Enabling test signing (bcdedit /set testsigning on) ..."
    bcdedit /set testsigning on
    if ($LASTEXITCODE -ne 0) { throw "bcdedit failed: $LASTEXITCODE" }
}

Write-Output ''
Write-Output '=== DONE. REBOOT REQUIRED before the driver can load. ==='
Write-Output 'After reboot, desktop shows a test-mode watermark: this is expected.'
Write-Output 'Then start the MOSLab server and use Crash Lab -> self-developed driver panel.'
