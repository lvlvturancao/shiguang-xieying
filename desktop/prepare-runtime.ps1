# 准备发行包自带运行时：嵌入式 Python 3.12 + 依赖（约 300 MB）
# 只有重新生成运行时时才需要跑；日常打包直接复用 runtime\python。
# 用法: powershell -ExecutionPolicy Bypass -File prepare-runtime.ps1 [-Force]
param([switch]$Force)
$ErrorActionPreference = 'Stop'

$repo    = Split-Path -Parent $PSScriptRoot
$target  = Join-Path $repo 'runtime\python'
$dlDir   = Join-Path $repo 'runtime\_dl'
$zip     = Join-Path $dlDir 'python-embed.zip'
$ver     = '3.12.10'

if ((Test-Path (Join-Path $target 'python.exe')) -and -not $Force) {
  Write-Host "运行时已存在: $target（要重建加 -Force）"
  exit 0
}

New-Item -ItemType Directory -Force -Path $dlDir | Out-Null
if (-not (Test-Path $zip)) {
  $url = "https://registry.npmmirror.com/-/binary/python/$ver/python-$ver-embed-amd64.zip"
  Write-Host "下载嵌入式 Python $ver ..."
  Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
}
if (Test-Path $target) { Remove-Item $target -Recurse -Force }
New-Item -ItemType Directory -Force -Path $target | Out-Null
Expand-Archive -LiteralPath $zip -DestinationPath $target -Force

# 嵌入式包默认不进 site-packages，这里显式打开，让 Lib\site-packages 生效
@"
python312.zip
.
Lib\site-packages
import site
"@ | Set-Content -Encoding ascii (Join-Path $target 'python312._pth')

$sitePackages = Join-Path $target 'Lib\site-packages'
New-Item -ItemType Directory -Force -Path $sitePackages | Out-Null

# 优先复用开发机上已验证的 work\python-deps（版本完全一致），缺失时再走 pip
$deps = Join-Path $repo 'work\python-deps'
if (Test-Path (Join-Path $deps 'cv2')) {
  Write-Host '复制 work\python-deps ...'
  robocopy $deps $sitePackages /E /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "复制依赖失败: $LASTEXITCODE" }
} else {
  Write-Host '未找到 work\python-deps，改用 pip 安装 requirements.txt ...'
  & (Join-Path $target 'python.exe') -m ensurepip | Out-Null
  & (Join-Path $target 'python.exe') -m pip install --no-warn-script-location `
    --only-binary=:all: --target $sitePackages -r (Join-Path $repo 'requirements.txt')
}

# VC++ 运行库（cv2 / onnxruntime 依赖），随包带上避免干净机器缺 DLL
foreach ($dll in @('msvcp140.dll', 'vcruntime140_1.dll', 'vcruntime140.dll', 'concrt140.dll')) {
  $src = Join-Path $env:SystemRoot "System32\$dll"
  if ((Test-Path $src) -and -not (Test-Path (Join-Path $target $dll))) { Copy-Item $src $target -Force }
}

& (Join-Path $target 'python.exe') -c "import sys, numpy, cv2, onnxruntime, tokenizers, PIL, rawpy, pillow_heif; print('runtime ok', sys.version.split()[0], 'cv2', cv2.__version__, 'ort', onnxruntime.__version__)"
Write-Host "运行时就绪: $target"
