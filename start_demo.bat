@echo off
setlocal
cd /d "%~dp0"
title Ecom Recon Demo Launcher

if not exist ".venv\Scripts\python.exe" (
  echo [ERROR] .venv not found.
  echo Run once:  python -m venv .venv ^&^& .venv\Scripts\python.exe -m pip install -r requirements.txt
  pause
  exit /b 1
)

rem Already running? Just open the browser.
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8000/healthz' -TimeoutSec 2; if ($r.StatusCode -eq 200) { exit 0 } else { exit 1 } } catch { exit 1 }"
if %errorlevel%==0 (
  echo Server is already running on http://127.0.0.1:8000
  start "" "http://127.0.0.1:8000/"
  exit /b 0
)

echo Starting Ecom Recon demo server on http://127.0.0.1:8000 ...
start "Ecom Recon Demo Server" /min ".venv\Scripts\python.exe" -m uvicorn app.main:app --host 127.0.0.1 --port 8000

rem Wait until /healthz answers (max 30s)
powershell -NoProfile -Command "$ok=$false; for($i=0;$i -lt 60;$i++){ try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8000/healthz' -TimeoutSec 2; if ($r.StatusCode -eq 200) { $ok=$true; break } } catch {}; Start-Sleep -Milliseconds 500 }; if(-not $ok){ exit 1 }"
if not %errorlevel%==0 (
  echo [ERROR] Server did not become ready. Check the "Ecom Recon Demo Server" window.
  pause
  exit /b 1
)

start "" "http://127.0.0.1:8000/"
echo Ready. Opening browser...
timeout /t 2 /nobreak >nul
endlocal
