# Runs the second-domain rehearsal with Windows kept awake (released when it ends).
# Usage: powershell -File test\rehearse.ps1   -> writes ledger\rehearsal-library.json
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
Add-Type -Namespace Harness -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);'
[void][Harness.Power]::SetThreadExecutionState([uint32]'0x80000003')
try { node test/fake-world-library.js } finally { [void][Harness.Power]::SetThreadExecutionState([uint32]'0x80000000') }
