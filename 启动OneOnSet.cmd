@echo off
setlocal
cd /d "%~dp0"
where node.exe >nul 2>nul
if errorlevel 1 (
  echo Node.js 22.18 or higher is required.
  pause
  exit /b 1
)
rem Rebuild once if this checkout still has the pre-rename frontend.
if not exist "dist\index.html" goto build
findstr /C:"OneOnSet" "dist\index.html" >nul
if not errorlevel 1 goto start
:build
if not exist "node_modules\.bin\vite.cmd" (
  call npm ci
  if errorlevel 1 goto failed
)
call npm run build
if errorlevel 1 goto failed
:start
node server\index.ts --open
if errorlevel 1 goto failed
exit /b 0
:failed
pause
exit /b 1
