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
$version = '0.1.3'

# 运行期真正被读取的模型；引用不到的 fp32 变体（约 578 MB）不打包。
# 文本塔（clip-text-*.onnx，约 62 MB）也不带：只带编译好的文本原型缓存，
# 缓存缺失时 classify_batch.py 会给出明确的报错，不会静默算错。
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

# 自带解释器：嵌入式 Python 3.12 + 依赖（约 300 MB），用户不需要装 Python
$runtimeSrc = Join-Path $repo 'runtime\python'
if (-not (Test-Path (Join-Path $runtimeSrc 'python.exe'))) { throw "缺少自带运行时: $runtimeSrc（先跑 desktop\prepare-runtime.ps1）" }
Write-Host '复制自带 Python 运行时 ...'
robocopy $runtimeSrc (Join-Path $appDir 'runtime\python') /E /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "复制运行时失败: $LASTEXITCODE" }

# 用户数据放安装目录下的 data\（与 resources\app 平级），升级时整包覆盖不会碰到它。
# 包里只放程序自带的文本原型缓存；索引、缩略图、分类结果都不进包。
$portableData = Join-Path $portable 'data'
New-Item -ItemType Directory -Force -Path $portableData | Out-Null

# 文本原型向量：只含提示词编码结果，没有用户数据；带上可省掉 242 MB 的 CLIP 文本模型
$proto = Join-Path $repo 'prototype\data\clip-text-prototypes-v2.json'
if (Test-Path $proto) { Copy-Item $proto (Join-Path $portableData 'clip-text-prototypes-v2.json') -Force }

if ($KeepData -and (Test-Path (Join-Path $repo 'prototype\data\index.json'))) {
  Copy-Item (Join-Path $repo 'prototype\data\index.json') (Join-Path $portableData 'index.json') -Force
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

# ---- 瘦身：只删运行期用不到的东西，不碰任何代码或模型 ----
$before = (Get-ChildItem $portable -Recurse -File | Measure-Object Length -Sum).Sum / 1MB

# 1) Electron 只有中文界面，其它 50 多个语言包（约 48 MB）用不到；en-US 留作兜底
Write-Host '裁剪 Electron 语言包 ...'
Get-ChildItem (Join-Path $portable 'locales') -File -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -notin @('zh-CN.pak', 'en-US.pak') } |
  Remove-Item -Force -ErrorAction SilentlyContinue

# 2) 许可证文本 5.5 MB，界面上看不到；法律声明仍在 LICENSE 与关于页
$lic = Join-Path $portable 'LICENSES.chromium.html'
if (Test-Path $lic) { Remove-Item $lic -Force }

# 3) Python 侧的编译缓存、类型桩、自带测试套件（共约 30 MB）
Write-Host '清理 Python 运行时的冗余文件 ...'
$site = Join-Path $appDir 'runtime\python'
Get-ChildItem $site -Recurse -Directory -Filter '__pycache__' -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
Get-ChildItem $site -Recurse -Directory -ErrorAction SilentlyContinue |
  Where-Object { $_.Name -in @('tests', 'test') } |
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
Get-ChildItem $site -Recurse -File -ErrorAction SilentlyContinue |
  Where-Object { $_.Extension -in @('.pyi', '.pyx', '.pxd', '.pdb', '.lib', '.exp') } |
  Remove-Item -Force -ErrorAction SilentlyContinue

$after = (Get-ChildItem $portable -Recurse -File | Measure-Object Length -Sum).Sum / 1MB
Write-Host ("瘦身: {0:N0} MB -> {1:N0} MB（省 {2:N0} MB）" -f $before, $after, ($before - $after))

if ($Zip) {
  $zipName = "shiguang-xieying-$version-win64.zip"
  $zipPath = Join-Path $repo "dist\$zipName"
  if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
  Write-Host "压缩 $zipName ..."
  Compress-Archive -Path (Join-Path $portable '*') -DestinationPath $zipPath -CompressionLevel Optimal
  Write-Host ("发行包: {0}（{1:N1} MB）" -f $zipPath, ((Get-Item $zipPath).Length / 1MB))
}





