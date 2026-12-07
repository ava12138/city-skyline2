$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
    Write-Host "==> content validation"
    python tools/validate.py
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host "==> build manifest (for render metadata)"
    python tools/build.py
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host "==> render PNG plates"
    python scripts/render_maps.py
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host "==> refresh manifest with PNG hashes"
    python tools/build.py
    exit $LASTEXITCODE
}
finally {
    Pop-Location
}
