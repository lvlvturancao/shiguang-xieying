@echo off
setlocal EnableExtensions

set "PROJECT_ROOT=%~dp0"
set "SERVER_SCRIPT=%PROJECT_ROOT%prototype\server.mjs"
set "NODE_EXE="
set "CURL_EXE=%SystemRoot%\System32\curl.exe"

if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LocalAppData%\Programs\nodejs\node.exe" set "NODE_EXE=%LocalAppData%\Programs\nodejs\node.exe"
if not defined NODE_EXE for /f "delims=" %%N in ('where.exe node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%N"

if not exist "%SERVER_SCRIPT%" (
  echo Server script not found: "%SERVER_SCRIPT%"
  pause
  exit /b 1
)
if not defined NODE_EXE (
  echo Node.js was not found. Please check the Node.js installation.
  pause
  exit /b 1
)
if not exist "%CURL_EXE%" set "CURL_EXE=curl.exe"
if not exist "%PROJECT_ROOT%work" mkdir "%PROJECT_ROOT%work"

rem If port 4173 is already held by an old service (old code), kill it first so this start loads the latest code.
for /f "tokens=5" %%P in ('netstat -ano ^| findstr ":4173" ^| findstr "LISTENING"') do (
  taskkill /F /PID %%P >nul 2>&1
)
timeout /t 2 /nobreak >nul

rem Use a visible minimized window so the local service remains easy to inspect.
start "Classification Workbench (Node.js)" /min "%NODE_EXE%" "%SERVER_SCRIPT%"

set /a ATTEMPTS=0
:wait_for_service
set /a ATTEMPTS+=1
netstat -an | findstr ":4173" | findstr "LISTENING" >nul 2>&1
if not errorlevel 1 goto open_page
if %ATTEMPTS% GEQ 30 goto start_failed
timeout /t 1 /nobreak >nul
goto wait_for_service

:open_page
start "" "http://localhost:4173/"
goto done

:start_failed
echo The workbench did not become ready on http://localhost:4173/.
echo The service did not start. Check Node.js and the server script.
pause
exit /b 1

:done
endlocal
