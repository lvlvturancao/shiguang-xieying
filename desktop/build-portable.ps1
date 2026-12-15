# 生成解压即用的便携版（自带 Python 运行时，不依赖用户安装 Python）
# 用法: powershell -ExecutionPolicy Bypass -File build-portable.ps1 [-KeepData] [-Zip]
param(
  [switch]$KeepData,   # 带上现有 index.json（默认全新空库）
  [switch]$Zip         # 额外压成发行 zip
)
$ErrorActionPreference = 'Stop'

$repo    = Split-Path -Parent $PSScriptRoot
$dist    = Join-Path $repo 'dist\拾光撷影'
$portable = Join-Path $repo 'dist\拾光撷影-便携版'
$appDir  = Join-Path $portable 'resources\app'
$version = '0.0.3'

# 运行期真正被读取的模型；引用不到的 fp32 变体（约 578 MB）不打包
$modelFiles = @(
  'yunet.onnx',                # 人脸检测
  'sface.onnx',                # 人脸特征
  'clip-vision-quantized.onnx',# 场景分类
  'clip-text-quantized.onnx',  # 文本原型重建兜底（缓存缺失时才用）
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

# 自带解释器：嵌入式 Python 3.12 + 依赖（约 300 MB），用户不需要装 Python
$runtimeSrc = Join-Path $repo 'runtime\python'
if (-not (Test-Path (Join-Path $runtimeSrc 'python.exe'))) { throw "缺少自带运行时: $runtimeSrc（先跑 desktop\prepare-runtime.ps1）" }
Write-Host '复制自带 Python 运行时 ...'
robocopy $runtimeSrc (Join-Path $appDir 'runtime\python') /E /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "复制运行时失败: $LASTEXITCODE" }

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

if ($Zip) {
  $zipName = "shiguang-xieying-$version-win64.zip"
  $zipPath = Join-Path $repo "dist\$zipName"
  if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
  Write-Host "压缩 $zipName ..."
  Compress-Archive -Path (Join-Path $portable '*') -DestinationPath $zipPath -CompressionLevel Optimal
  Write-Host ("发行包: {0}（{1:N1} MB）" -f $zipPath, ((Get-Item $zipPath).Length / 1MB))
}
