# 重新构建「拾光撷影」桌面版（绿色包）
# 用法: powershell -ExecutionPolicy Bypass -File build.ps1
$ErrorActionPreference = 'Stop'

$repo      = Split-Path -Parent $PSScriptRoot          # D:\code\分类管理
$desktop   = $PSScriptRoot
$download  = Join-Path $desktop '_download'
$electronDir = Join-Path $download 'electron'
$dist      = Join-Path $repo 'dist\拾光撷影'
$assets    = Join-Path $desktop 'assets'
$version   = 'v45.7.0'

function Ensure-Electron {
  if (Test-Path (Join-Path $electronDir 'electron.exe')) { return }
  New-Item -ItemType Directory -Force -Path $download | Out-Null
  $zip = Join-Path $download 'electron.zip'
  if (-not (Test-Path $zip)) {
    $url = "https://registry.npmmirror.com/-/binary/electron/$version/electron-$version-win32-x64.zip"
    Write-Host "下载 Electron $version ..."
    Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
  }
  Write-Host "解压 Electron ..."
  Expand-Archive -LiteralPath $zip -DestinationPath $electronDir -Force
}

Ensure-Electron

Get-Process -Name '拾光撷影' -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Milliseconds 800

if (Test-Path $dist) { Remove-Item $dist -Recurse -Force }
New-Item -ItemType Directory -Force -Path $dist | Out-Null
robocopy $electronDir $dist /E /NFL /NDL /NJH /NJS /NP | Out-Null
Rename-Item (Join-Path $dist 'electron.exe') '拾光撷影.exe'
Remove-Item (Join-Path $dist 'resources\default_app.asar') -Force -ErrorAction SilentlyContinue

$appDir = Join-Path $dist 'resources\app'
New-Item -ItemType Directory -Force -Path $appDir | Out-Null
Copy-Item (Join-Path $desktop 'main.cjs') $appDir -Force
if (Test-Path (Join-Path $desktop 'preload.cjs')) {
  Copy-Item (Join-Path $desktop 'preload.cjs') $appDir -Force
}
Copy-Item (Join-Path $desktop 'package.json') $appDir -Force
Copy-Item (Join-Path $assets 'icon-src.png') (Join-Path $appDir 'icon.png') -Force

foreach ($name in @('prototype', 'models', 'work')) {
  cmd /c mklink /J (Join-Path $appDir $name) (Join-Path $repo $name) | Out-Null
}

Copy-Item (Join-Path $assets '拾光撷影.ico') (Join-Path $dist '拾光撷影.ico') -Force
$rcedit = Join-Path $assets 'rcedit.exe'
if (Test-Path $rcedit) {
  & $rcedit (Join-Path $dist '拾光撷影.exe') `
    --set-icon (Join-Path $assets '拾光撷影.ico') `
    --set-version-string 'ProductName' '拾光撷影' `
    --set-version-string 'FileDescription' '拾光撷影 · 本地图片视频管理与智能分类' `
    --set-version-string 'CompanyName' '拾光撷影' `
    --set-file-version '0.1.1' --set-product-version '0.1.1'
}

$desktopPath = [Environment]::GetFolderPath('Desktop')
$ws = New-Object -ComObject WScript.Shell
$lnk = $ws.CreateShortcut((Join-Path $desktopPath '拾光撷影.lnk'))
$lnk.TargetPath = Join-Path $dist '拾光撷影.exe'
$lnk.WorkingDirectory = $dist
$lnk.IconLocation = Join-Path $dist '拾光撷影.ico'
$lnk.Description = '拾光撷影 · 照片人物分类'
$lnk.Save()

Write-Host "构建完成: $dist"






