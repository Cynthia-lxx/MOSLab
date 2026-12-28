# MOSLab WinUI GUI launcher (Prana-2 area).
# Starts the backend on 9108 if not healthy, then opens the GUI client.
$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = Split-Path -Parent $root
$exe  = Join-Path $root "MosLab.Gui\bin\x64\Debug\net8.0-windows10.0.19041.0\MosLab.Gui.exe"
$py   = Join-Path $repo ".venv\Scripts\python.exe"
$port = 9108

if (-not (Test-Path $exe)) {
    Write-Host "[gui] client not built: $exe"
    Write-Host "[gui] build first: dotnet build gui-winui\MosLab.Gui\MosLab.Gui.csproj -p:Platform=x64"
    exit 1
}

function Test-Backend {
    try {
        Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/syscalls/catalog" -TimeoutSec 2 | Out-Null
        return $true
    } catch {
        return $false
    }
}

if (Test-Backend) {
    Write-Host "[gui] backend already healthy on $port, reusing"
} else {
    $listeners = netstat -ano | Select-String ":$port\s"
    if ($listeners) {
        Write-Host "[gui] port $port is occupied by another process, aborting:"
        $listeners | ForEach-Object { Write-Host $_.Line }
        exit 1
    }
    Write-Host "[gui] starting backend on $port ..."
    Start-Process -FilePath $py `
        -ArgumentList @("-u", "main.py", "--port", "$port", "--no-browser") `
        -WorkingDirectory $repo -WindowStyle Hidden
    $deadline = (Get-Date).AddSeconds(40)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 2
        if (Test-Backend) { break }
    }
    if (-not (Test-Backend)) {
        Write-Host "[gui] backend did not become healthy within 40s, aborting"
        exit 1
    }
    Write-Host "[gui] backend ready"
}

$env:DOTNET_ROOT = Join-Path $root ".dotnet"
Start-Process -FilePath $exe
Write-Host "[gui] client launched"
