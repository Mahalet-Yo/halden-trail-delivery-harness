# Starts the harness. Settings come from a file named .env in this folder (git ignores it):
#   Relay (recommended, no public address):  SIMHOURS_RELAY_KEY=swrelay.v1....
#   HTTPS through a Cloudflare quick tunnel:  SIMHOURS_SIGNING_SECRET=whsec_...
# With a relay key, no tunnel is started. Stop with Ctrl+C.
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
# Keep Windows awake while the harness runs and the screen on: this laptop uses Modern Standby, which sleeps and drops the network as soon as the screen turns off. Released when this
# window closes. Rehearsals 4 and 5 stalled because the laptop slept mid-build. Closing the lid
# can still sleep the machine, depending on power settings.
Add-Type -Namespace Harness -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);'
[void][Harness.Power]::SetThreadExecutionState([uint32]'0x80000003')  # ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED
Write-Host 'Keeping Windows awake and the screen on while the harness runs.' -ForegroundColor DarkGray
if (Test-Path .env) {
  Get-Content .env | Where-Object { $_ -match '^\s*([A-Z_]+)\s*=\s*(.+?)\s*$' } | ForEach-Object { Set-Item "env:$($Matches[1])" $Matches[2] }
}
if ($env:SIMHOURS_RELAY_KEY) {
  Write-Host "Relay mode: the harness connects out to Sim Hours. Register the endpoint with Transport: Relay." -ForegroundColor Green
  # If the harness ever exits, start it again (state is saved; actions are idempotent). Its error
  # output is kept in data\server-stderr.log (Larkspur run 6: it stopped twice with no record).
  $ErrorActionPreference = 'Continue'
  while ($true) {
    cmd /c "node src\server.js 2>>data\server-stderr.log"
    Write-Warning "Harness exited (code $LASTEXITCODE) at $((Get-Date).ToUniversalTime().ToString('HH:mm:ss')) UTC; restarting in 3 s. Errors: data\server-stderr.log"
    Start-Sleep -Seconds 3
  }
}
if (-not ($env:SIMHOURS_SIGNING_SECRET -or $env:SIMHOURS_SECRET)) { Write-Warning 'SIMHOURS_SIGNING_SECRET is not set: signatures are not checked. Fine for registering; set it in .env and restart before Check health.' }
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
