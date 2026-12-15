# CodexGravity Windows 一键联动启动脚本
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot

$nodeExe = $null
$cmd = Get-Command node -ErrorAction SilentlyContinue
if ($cmd) {
  $nodeExe = $cmd.Source
}
if (-not $nodeExe) {
  $codexTools = Join-Path $env:USERPROFILE '.codex\tools'
  if (Test-Path $codexTools) {
    $cand = Get-ChildItem -Path $codexTools -Directory -Filter 'node-*' -ErrorAction SilentlyContinue |
      Sort-Object Name -Descending |
      ForEach-Object { Join-Path $_.FullName 'node.exe' } |
      Where-Object { Test-Path $_ } |
      Select-Object -First 1
    if ($cand) { $nodeExe = $cand }
  }
}
if (-not $nodeExe) {
  throw '未找到 Node.js (需要 v22+)，请先安装 Node.js 或将其加入系统 PATH。'
}

Set-Location $projectRoot
& $nodeExe (Join-Path $projectRoot 'src\index.mjs') @args
