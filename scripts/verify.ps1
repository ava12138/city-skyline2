$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
    Write-Host "==> content validation"
    python tools/validate.py
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host "==> page entries / generated payloads"
    node tools/check_html_js.cjs
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host "==> generated files / manifest drift"
    python tools/build.py --check
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host "==> UI contract unit test"
    node tools/contract_test.cjs
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host "==> draft / proposal / import unit test"
    node tools/ui_logic_test.cjs
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    if (-not (Test-Path "node_modules\typescript")) {
        Write-Host "==> installing web dependencies (one time)"
        npm install
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    Write-Host "==> TypeScript + Vite build"
    npm run build:web
    exit $LASTEXITCODE
}
finally {
    Pop-Location
}
