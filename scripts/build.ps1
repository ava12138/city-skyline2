$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
    Write-Host "==> content validation"
    python tools/validate.py
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host "==> build data payloads and manifest"
    python tools/build.py
    exit $LASTEXITCODE
}
finally {
    Pop-Location
}
