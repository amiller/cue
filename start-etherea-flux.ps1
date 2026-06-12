$ErrorActionPreference = "Stop"

# Local-FluxRT show launcher. Unlike start-etherea-longlive.ps1 this sets NO
# Scope/RunPod/RTMP overrides: with the stale pod URLs in env the server binds
# the video output to scope.longlive and every prompt fanout 404s at the dead
# pod instead of reaching the local FluxRT fanout. Providers and fanout URLs
# come from .env (CUE_VIDEO_OUTPUT_PROVIDER, CUE_ETHEREA_FLUXRT_FANOUT_URL).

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

$env:CUE_DEFAULT_SESSION_ID = "demo"
# resolveVideoOutputProvider() matches single values only — the .env list value
# "odyssey,flux" matches nothing and silently falls through to "longlive"
# (scope pod), sending every prompt fanout to a dead RunPod URL. Pin fluxrt.
$env:CUE_VIDEO_OUTPUT_PROVIDER = "fluxrt"

Set-Location $PSScriptRoot
npm exec tsx -- packages/server/src/application/cue-server.cli.ts examples/etherea-prompt/server.config.ts
