$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
    Write-Host "==> full build: content + manifest + TypeScript + Vite"
    npm run build
    exit $LASTEXITCODE
}
finally {
    Pop-Location
}
