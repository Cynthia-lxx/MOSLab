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

# Result JSON is written on EVERY exit path (success / handled failure /
# exception): a terminating error must never leave the API channel waiting.
function WriteResult([bool]$ok, [string]$error, $stores, $signed, $ts, $log) {
    if (-not $ResultPath) { return }
    $result = [ordered]@{ ok = $ok; error = $error;
        storesOk = [bool]$stores; signedOk = [bool]$signed;
        testsigningOk = [bool]$ts; log = $log;
        finished = (Get-Date -Format o) }
    try {
        $json = $result | ConvertTo-Json -Depth 3
        [IO.File]::WriteAllText($ResultPath, $json, [Text.Encoding]::UTF8)
    } catch { Write-Output "result write failed: $_" }
}

$log = New-Object System.Collections.Generic.List[string]
function Note($m) { Write-Output $m; $log.Add([string]$m) }

# Native tools may write to stderr even on success; under EAP=Stop the 2>&1
# redirection turns those lines into terminating errors (classic PS 5.1).
# Run native segments with EAP=Continue and judge by $LASTEXITCODE instead.
function InvokeNative([scriptblock]$cmd) {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $cmd 2>&1 | ForEach-Object { Note ("$_") }
        return $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prev
    }
}

try {
    $ErrorActionPreference = 'Stop'

    # --- 0. admin check -------------------------------------------------------
    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
        ).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if (-not $isAdmin) {
        Note "NOT elevated: open an ADMIN PowerShell and re-run."
        WriteResult $false "not_elevated" $false $false $false $log
        exit 1
    }

    $root = $PSScriptRoot              # mosfault\ (dev) or resources dir (packaged)
    if (-not $SysPath) { $SysPath = Join-Path $root 'build\mosfault.sys' }
    $sys = $SysPath
    $build = Split-Path $sys -Parent
    if (-not (Test-Path $sys)) {
        Note "mosfault.sys not found at $sys"
        WriteResult $false "sys_missing" $false $false $false $log
        exit 1
    }
    Note "driver: $sys"

    # --- 1. self-signed code signing cert ------------------------------------
    # Keep the cert in CurrentUser\My: this signtool build neither finds
    # machine-store keys (/sm is a no-op) nor matches /n reliably -- /sha1
    # selection against the user store is the one path that always works.
    $cn = 'CN=moslab-mosfault-test'
    $cert = Get-ChildItem Cert:\CurrentUser\My |
        Where-Object { $_.Subject -eq $cn -and $_.HasPrivateKey } |
        Sort-Object NotAfter -Descending | Select-Object -First 1
    if (-not $cert) {
        Note "creating self-signed code signing cert ($cn) ..."
        $cert = New-SelfSignedCertificate -Subject $cn -Type CodeSigningCert `
            -KeyUsage DigitalSignature, KeyEncipherment `
            -KeyAlgorithm RSA -KeyLength 2048 `
            -NotAfter (Get-Date).AddYears(3) `
            -CertStoreLocation Cert:\CurrentUser\My
    } else {
        Note "reusing existing cert: $($cert.Thumbprint)"
    }
    # drop the stale machine-store copy left by earlier script revisions
    Get-ChildItem Cert:\LocalMachine\My |
        Where-Object { $_.Subject -eq $cn } |
        Remove-Item -Force -Confirm:$false

    # --- 2. export public cert ------------------------------------------------
    New-Item -ItemType Directory -Force $build | Out-Null
    $cerPath = Join-Path $build 'mosfault-test.cer'
    [IO.File]::WriteAllBytes($cerPath, $cert.Export('Cert'))

    # --- 3. trust stores ------------------------------------------------------
    # Root: chain anchor. TrustedPublisher: kernel-mode driver signing rule.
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
    # drop same-CN leftovers from earlier revisions so verify trusts exactly one
    foreach ($store in 'Root', 'TrustedPublisher') {
        Get-ChildItem "Cert:\LocalMachine\$store" |
            Where-Object { $_.Subject -eq $cn -and $_.Thumbprint -ne $cert.Thumbprint } |
            Remove-Item -Force -Confirm:$false
    }

    # --- 4. sign the driver ---------------------------------------------------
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
        $rc = InvokeNative { & $signtool.FullName sign /fd SHA256 /sha1 $cert.Thumbprint $sys }
        if ($rc -eq 0) {
            $signedOk = $true
            $null = InvokeNative { & $signtool.FullName verify /pa $sys }
        } else {
            Note "signtool sign failed: $rc"
        }
    }

    # --- 5. test signing ------------------------------------------------------
    $tsOk = $false
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        # full BCD dump is noise for the log panel: capture it silently
        $enumOut = (& bcdedit /enum '{current}' 2>&1 | ForEach-Object { "$_" }) -join "`n"
    } finally {
        $ErrorActionPreference = $prev
    }
    if ($enumOut -match 'testsigning\s+Yes') {
        Note "testsigning already on."
        $tsOk = $true
    } else {
        Note "enabling test signing (bcdedit /set testsigning on) ..."
        $rc = InvokeNative { bcdedit /set testsigning on }
        if ($rc -eq 0) {
            $tsOk = $true
            Note "reboot required before the driver can load."
        } else {
            Note "bcdedit failed: $rc"
            # the classic blocker: testsigning is protected by Secure Boot
            try {
                $sb = Confirm-SecureBootUEFI
                Note "Secure Boot state: $sb"
                if ($sb) {
                    Note "Secure Boot ON protects the testsigning element."
                    Note "Disable Secure Boot in UEFI firmware (pause BitLocker first), then re-run."
                }
            } catch {
                Note "Secure Boot state: unknown"
            }
        }
    }

    $ok = $storesOk -and $signedOk -and $tsOk
    Note "=== setup complete, ok=$ok (reboot before loading unless testsigning was on) ==="
    WriteResult $ok "" $storesOk $signedOk $tsOk $log
    exit 0
} catch {
    Note ("exception: " + $_.ToString())
    Note ("at: " + $_.InvocationInfo.PositionMessage)
    WriteResult $false "exception" $false $false $false $log
    exit 1
}
