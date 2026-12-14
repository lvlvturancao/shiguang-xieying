# 生成不依赖源码目录的便携版
# 用法: powershell -ExecutionPolicy Bypass -File build-portable.ps1 [-KeepData] [-WithPython]
param(
  [switch]$KeepData,   # 带上现有 index.json（默认全新空库）
  [switch]$WithPython  # 带上 work\python-deps（运行时依赖，约 293 MB）
)
$ErrorActionPreference = 'Stop'

$repo    = Split-Path -Parent $PSScriptRoot
$dist    = Join-Path $repo 'dist\拾光撷影'
$portable = Join-Path $repo 'dist\拾光撷影-便携版'
$appDir  = Join-Path $portable 'resources\app'

# 运行期真正被读取的模型；引用不到的 fp32 变体（约 578 MB）不打包
$modelFiles = @(
  'yunet.onnx',                # 人脸检测
  'sface.onnx',                # 人脸特征
  'clip-vision-quantized.onnx',# 场景分类
  'clip-tokenizer.json',
  'clip-preprocessor.json'
)

if (-not (Test-Path (Join-Path $dist '拾光撷影.exe'))) {
  throw "先运行 build.ps1 生成 $dist"
}

$running = Get-Process -Name '拾光撷影' -ErrorAction SilentlyContinue
if ($running) { throw '请先关闭正在运行的「拾光撷影」' }

if (Test-Path $portable) { Remove-Item $portable -Recurse -Force }

Write-Host '复制程序文件 ...'
robocopy $dist $portable /E /NFL /NDL /NJH /NJS /NP /XD prototype models work userdata | Out-Null
# dist 里这三个是 Junction，已被 /XD 跳过；若仍有残留目录则清掉
foreach ($name in @('prototype', 'models', 'work')) {
  $leftover = Join-Path $appDir $name
  if (Test-Path $leftover) { Remove-Item $leftover -Recurse -Force -ErrorAction SilentlyContinue }
}

# 只带代码：data 里是用户真实索引、缩略图和人脸缓存，一律不带
Write-Host '复制 prototype（不含 data）...'
robocopy (Join-Path $repo 'prototype') (Join-Path $appDir 'prototype') /E /NFL /NDL /NJH /NJS /NP `
  /XD '__pycache__' 'tests' 'data' | Out-Null

Write-Host '复制 models（仅运行必需的模型）...'
$modelDir = Join-Path $appDir 'models'
New-Item -ItemType Directory -Force -Path $modelDir | Out-Null
foreach ($name in $modelFiles) {
  $src = Join-Path $repo "models\$name"
  if (-not (Test-Path $src)) { throw "缺少模型文件: $src" }
  Copy-Item $src (Join-Path $modelDir $name) -Force
}

New-Item -ItemType Directory -Force -Path (Join-Path $appDir 'work') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $appDir 'work\python-deps') | Out-Null
if ($WithPython) {
  Write-Host '复制 python-deps（较慢）...'
  robocopy (Join-Path $repo 'work\python-deps') (Join-Path $appDir 'work\python-deps') /E /NFL /NDL /NJH /NJS /NP | Out-Null
}

$dataDir = Join-Path $appDir 'prototype\data'
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

# 文本原型向量：只含提示词编码结果，没有用户数据；带上可省掉 242 MB 的 CLIP 文本模型
$proto = Join-Path $repo 'prototype\data\clip-text-prototypes-v2.json'
if (Test-Path $proto) { Copy-Item $proto (Join-Path $dataDir 'clip-text-prototypes-v2.json') -Force }

if ($KeepData -and (Test-Path (Join-Path $repo 'prototype\data\index.json'))) {
  Copy-Item (Join-Path $repo 'prototype\data\index.json') (Join-Path $dataDir 'index.json') -Force
}

# 说明文档随包发布：根目录给第一次解压的人看，app 目录给程序内引用
foreach ($name in @('README.md', 'LICENSE')) {
  $src = Join-Path $repo $name
  if (Test-Path $src) {
    Copy-Item $src $portable -Force
    Copy-Item $src $appDir -Force
  }
}

$size = (Get-ChildItem $portable -Recurse -File | Measure-Object Length -Sum).Sum / 1MB
Write-Host ("便携版完成: {0}（{1:N0} MB）" -f $portable, $size)
