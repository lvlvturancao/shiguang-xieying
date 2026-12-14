# 生成不依赖源码目录的便携版
# 用法: powershell -ExecutionPolicy Bypass -File build-portable.ps1 [-KeepData] [-WithPython]
param(
  [switch]$KeepData,   # 带上现有 index.json（默认全新空库）
  [switch]$WithPython  # 带上 work\python-deps（约 195 MB），换机器才能识别人脸
)
$ErrorActionPreference = 'Stop'

$repo    = Split-Path -Parent $PSScriptRoot
$dist    = Join-Path $repo 'dist\拾光撷影'
$portable = Join-Path $repo 'dist\拾光撷影-便携版'
$appDir  = Join-Path $portable 'resources\app'

if (-not (Test-Path (Join-Path $dist '拾光撷影.exe'))) {
  throw "先运行 build.ps1 生成 $dist"
}

$running = Get-Process -Name '拾光撷影' -ErrorAction SilentlyContinue
if ($running) { throw '请先关闭正在运行的「拾光撷影」' }

if (Test-Path $portable) { Remove-Item $portable -Recurse -Force }

Write-Host '复制程序文件 ...'
robocopy $dist $portable /E /NFL /NDL /NJH /NJS /NP /XD prototype models work userdata | Out-Null
cmd /c rmdir (Join-Path $appDir 'prototype') 2>$null
cmd /c rmdir (Join-Path $appDir 'models') 2>$null
cmd /c rmdir (Join-Path $appDir 'work') 2>$null

Write-Host '复制 prototype（跳过人脸缓存图）...'
robocopy (Join-Path $repo 'prototype') (Join-Path $appDir 'prototype') /E /NFL /NDL /NJH /NJS /NP `
  /XD '__pycache__' 'tests' (Join-Path $repo 'prototype\data\faces') (Join-Path $repo 'prototype\data\thumbnails') `
  (Join-Path $repo 'prototype\data\picker-result') | Out-Null

Write-Host '复制 models ...'
robocopy (Join-Path $repo 'models') (Join-Path $appDir 'models') /E /NFL /NDL /NJH /NJS /NP | Out-Null

New-Item -ItemType Directory -Force -Path (Join-Path $appDir 'work') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $appDir 'work\python-deps') | Out-Null
if ($WithPython) {
  Write-Host '复制 python-deps（较慢）...'
  robocopy (Join-Path $repo 'work\python-deps') (Join-Path $appDir 'work\python-deps') /E /NFL /NDL /NJH /NJS /NP | Out-Null
}

$dataDir = Join-Path $appDir 'prototype\data'
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
if ($KeepData -and (Test-Path (Join-Path $repo 'prototype\data\index.json'))) {
  Copy-Item (Join-Path $repo 'prototype\data\index.json') (Join-Path $dataDir 'index.json') -Force
}

Write-Host "便携版完成: $portable"
