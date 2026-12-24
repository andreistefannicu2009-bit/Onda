@echo off
setlocal
cd /d "%~dp0"

if not exist "dist\index.html" (
  echo Building Onda...
  call npm run build
  if errorlevel 1 (
    echo Build failed. Press any key to close.
    pause >nul
    exit /b 1
  )
)

set "ONDA_URL=http://127.0.0.1:4179"

powershell -NoProfile -Command "try { Invoke-WebRequest -UseBasicParsing -Uri '%ONDA_URL%' -TimeoutSec 1 | Out-Null; exit 0 } catch { exit 1 }"
if errorlevel 1 (
  start "" /b node "%~dp0server.mjs"
  timeout /t 1 /nobreak >nul
)

where msedge >nul 2>nul
if %errorlevel%==0 (
  start "" msedge --app="%ONDA_URL%"
  exit /b 0
)

where chrome >nul 2>nul
if %errorlevel%==0 (
  start "" chrome --app="%ONDA_URL%"
  exit /b 0
)

start "" "%ONDA_URL%"
exit /b 0
