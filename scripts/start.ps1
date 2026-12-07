$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        throw "Node.js is required. Install Node 20.19+ and rerun start.bat."
    }
    if (-not (Get-Command python -ErrorAction SilentlyContinue)) {
        throw "Python is required for content validation/build. Install Python 3.9+ and rerun start.bat."
    }

    if (-not (Test-Path "node_modules\vite")) {
        Write-Host "==> installing web dependencies (one time)"
        npm install
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }

    $distIndex = Join-Path $root "dist\index.html"
    $needBuild = -not (Test-Path $distIndex)
    if (-not $needBuild) {
        $distTime = (Get-Item $distIndex).LastWriteTimeUtc
        $sources = @()
        foreach ($p in @("content", "src")) {
            if (Test-Path $p) { $sources += Get-ChildItem $p -Recurse -File }
        }
        foreach ($p in @("index.html", "traffic.html", "zoning.html", "vite.config.ts", "package.json")) {
            if (Test-Path $p) { $sources += Get-Item $p }
        }
        $latest = $sources | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
        if ($latest -and $latest.LastWriteTimeUtc -gt $distTime) { $needBuild = $true }
    }

    if ($needBuild) {
        Write-Host "==> building workbench"
        npm run build
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }

    Write-Host "==> starting local workbench (Ctrl+C to stop)"
    node tools/serve.mjs --open
    exit $LASTEXITCODE
}
finally {
    Pop-Location
}
