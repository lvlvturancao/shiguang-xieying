@echo off
setlocal EnableExtensions

rem Stop only the process listening on local port 4173.
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$lines = netstat -ano | Select-String 'LISTENING' | Select-String ':4173'; $lines | ForEach-Object { $fields = $_.ToString().Trim() -split '\s+'; Stop-Process -Id ([int]$fields[-1]) -Force -ErrorAction SilentlyContinue }"

endlocal
