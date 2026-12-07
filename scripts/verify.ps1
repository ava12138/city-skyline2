$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
    Write-Host "==> content validation"
    python tools/validate.py
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host "==> inline HTML scripts"
    node tools/check_html_js.cjs
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host "==> generated files / manifest drift"
    python tools/build.py --check
    exit $LASTEXITCODE
}
finally {
    Pop-Location
}
