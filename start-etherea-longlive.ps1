$ErrorActionPreference = "Stop"

foreach ($envPath in @(
  (Join-Path $PSScriptRoot ".env"),
  "C:\Users\Daisy\easel-agent-sdk\.env"
)) {
  if (-not (Test-Path $envPath)) { continue }
  Get-Content $envPath | ForEach-Object {
    if ($_ -match '^\s*(?:export\s+)?([^#=\s]+)=(.*)$') {
      $name = $matches[1].Trim()
      $value = $matches[2].Trim()
      if ($value -match '^[\"''](.*)[\"'']$') { $value = $matches[1] }
      [Environment]::SetEnvironmentVariable($name, $value, "Process")
    }
  }
}

$env:CUE_SCOPE_URL = "https://x634obj662sdc9-8000.proxy.runpod.net"
$env:SCOPE_URL = $env:CUE_SCOPE_URL
$env:CUE_SCOPE_WHEP_URL = "https://x634obj662sdc9-18889.proxy.runpod.net/longlive/whep"
$env:SCOPE_WHEP_URL = $env:CUE_SCOPE_WHEP_URL
$env:CUE_RTMP_URL = "rtmp://91.199.227.82:36581/longlive"
$env:RTMP_URL = $env:CUE_RTMP_URL
$env:CUE_DEFAULT_SESSION_ID = "demo"

Set-Location $PSScriptRoot
npm exec tsx -- packages/server/src/application/cue-server.cli.ts examples/etherea-prompt/server.config.ts
