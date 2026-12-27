# Downloads OSapi into .\OSapi and gets it ready to run. Windows.
# Changes nothing outside that folder and does not need administrator rights.

function Install-OSapi {
    # Set inside the function, so running this through iex leaves your session as it was.
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    $dir = Join-Path (Get-Location) 'OSapi'

    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        throw 'Node.js is missing. Install it from https://nodejs.org, then open a new PowerShell window and run this again.'
    }
    $version = [version]((node -v).TrimStart('v'))
    if ($version -lt [version]'22.19.0') {
        throw "Node.js 22.19 or newer is needed, and you have $version. Update it from https://nodejs.org, then open a new PowerShell window and run this again."
    }
    if (Test-Path $dir) { throw "$dir already exists. Move it away and run this again." }

    $tmp = Join-Path ([IO.Path]::GetTempPath()) ([IO.Path]::GetRandomFileName())
    New-Item -ItemType Directory $tmp | Out-Null
    try {
        Write-Host 'Downloading OSapi...'
        $zip = Join-Path $tmp 'osapi.zip'
        Invoke-WebRequest -UseBasicParsing -OutFile $zip `
            'https://github.com/Chupp-Development-Works/OSapi-api-gateway/archive/refs/heads/main.zip'
        Expand-Archive $zip (Join-Path $tmp 'out')
        Copy-Item -Recurse (Get-ChildItem (Join-Path $tmp 'out'))[0].FullName $dir
    } finally {
        Remove-Item -Recurse -Force $tmp
    }

    # npm.cmd, because Windows blocks npm.ps1 under its default script policy.
    $npm = if ($env:OS -eq 'Windows_NT') { 'npm.cmd' } else { 'npm' }
    $oldCi = $env:CI
    Push-Location $dir
    try {
        & $npm ci --no-fund --no-audit
        if ($LASTEXITCODE) { throw 'npm ci failed.' }
        $env:CI = '1'
        & $npm run db:local
        if ($LASTEXITCODE) { throw 'Creating the local database failed.' }
    } finally {
        $env:CI = $oldCi
        Pop-Location
    }

    Write-Host @"

OSapi is ready in $dir

  cd OSapi
  npm.cmd run dev          the gateway, at http://localhost:8787
  npm.cmd run dev:manage   the manager, at http://localhost:8788

To put it online, follow "Deploy" in README.md.
"@
}

Install-OSapi
