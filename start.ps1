# Starts the front door and a Cloudflare quick tunnel, then prints the https address to register.
# The secret is read from a file named .env in this folder, with a line like SIMHOURS_SECRET=... (git ignores .env).
# Stop both with Ctrl+C.
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
if (Test-Path .env) {
  Get-Content .env | Where-Object { $_ -match '^\s*([A-Z_]+)\s*=\s*(.+)\s*$' } | ForEach-Object { Set-Item "env:$($Matches[1])" $Matches[2] }
}
if (-not $env:SIMHOURS_SECRET) { Write-Warning 'SIMHOURS_SECRET is not set: auth is OFF. Fine for registering; set it in .env and restart before running the contract check.' }
$cf = "$env:USERPROFILE\tools\cloudflared\cloudflared.exe"
$log = Join-Path $env:TEMP 'halden-tunnel.log'
Remove-Item $log -ErrorAction SilentlyContinue
$server = Start-Process node -ArgumentList 'src/server.js' -NoNewWindow -PassThru
$tunnel = Start-Process $cf -ArgumentList 'tunnel', '--no-autoupdate', '--url', 'http://localhost:8787', '--logfile', $log -NoNewWindow -PassThru -RedirectStandardError "$log.err"
$url = $null
for ($i = 0; $i -lt 60 -and -not $url; $i++) {
  Start-Sleep -Seconds 1
  if (Test-Path $log) { $m = Select-String -Path $log -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' | Select-Object -First 1; if ($m) { $url = $m.Matches[0].Value } }
}
if ($url) { Write-Host "`nFront door: $url/mcp`n" -ForegroundColor Green } else { Write-Warning "No tunnel address yet; see $log" }
try { Wait-Process -Id $server.Id } finally { Stop-Process -Id $tunnel.Id -ErrorAction SilentlyContinue; Stop-Process -Id $server.Id -ErrorAction SilentlyContinue }
