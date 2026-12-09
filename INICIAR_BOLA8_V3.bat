@echo off
cd /d "%~dp0"
echo Liberando puertos 8128 y 8129 si habia una sesion anterior...
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":8128 " ^| findstr "LISTENING"') do (
  taskkill /PID %%a /F >nul 2>&1
)
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":8129 " ^| findstr "LISTENING"') do (
  taskkill /PID %%a /F >nul 2>&1
)
timeout /t 1 /nobreak >nul
echo Iniciando BOLA 8 PRO v3.0 Multi-Caja LAN...
if exist "cert.pem" (
  start "" "https://localhost:8128/index_v3.html"
) else (
  start "" "http://localhost:8128/index_v3.html"
)
python server_v3.py
pause
