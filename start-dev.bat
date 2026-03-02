@echo off
setlocal

REM =========================
REM Editable config variables
REM =========================
set "WEB_HOST=0.0.0.0"
set "WEB_PORT=3000"
set "API_HOST=0.0.0.0"
set "API_PORT=3001"
set "ENABLE_PREKEY_SESSIONS=true"
set "PREKEYS_ENABLED=true"

echo [start-dev] Validating Node.js and npm...
where node >nul 2>&1
if errorlevel 1 (
  echo [start-dev] Error: Node.js is not installed or not available in PATH.
  echo [start-dev] Install Node.js from https://nodejs.org/ and run this script again.
  exit /b 1
)

where npm >nul 2>&1
if errorlevel 1 (
  echo [start-dev] Error: npm is not installed or not available in PATH.
  echo [start-dev] Install Node.js from https://nodejs.org/ and run this script again.
  exit /b 1
)

if not exist "node_modules" (
  echo [start-dev] Dependencies missing ^(node_modules not found^). Running npm install...
  call npm install
  if errorlevel 1 (
    echo [start-dev] npm install failed.
    exit /b 1
  )
) else (
  echo [start-dev] Dependencies already installed. Skipping npm install.
)

echo [start-dev] Web URL: http://%WEB_HOST%:%WEB_PORT%
echo [start-dev] API URL: http://%API_HOST%:%API_PORT%
echo [start-dev] WEB_HOST delimiter check: [%WEB_HOST%]
echo [start-dev] API_HOST delimiter check: [%API_HOST%]
echo [start-dev] ENABLE_PREKEY_SESSIONS: [%ENABLE_PREKEY_SESSIONS%]
echo [start-dev] PREKEYS_ENABLED: [%PREKEYS_ENABLED%]

echo [start-dev] Starting API and Web services in separate windows...
start "VenCord API" cmd /k "set API_HOST=%API_HOST%&&set API_PORT=%API_PORT%&&set ENABLE_PREKEY_SESSIONS=%ENABLE_PREKEY_SESSIONS%&&set PREKEYS_ENABLED=%PREKEYS_ENABLED%&&npm run start:api"
start "VenCord Web" cmd /k "set WEB_HOST=%WEB_HOST%&&set WEB_PORT=%WEB_PORT%&&set ENABLE_PREKEY_SESSIONS=%ENABLE_PREKEY_SESSIONS%&&npm run start:web"

echo [start-dev] Both services launched. Close the opened windows to stop them.

endlocal
