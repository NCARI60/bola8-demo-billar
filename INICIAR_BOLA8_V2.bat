@echo off
cd /d "%~dp0"
echo Iniciando BOLA 8 PRO v2.0 en http://localhost:8128/index_v2.html ...
start "" "http://localhost:8128/index_v2.html"
python -m http.server 8128
pause
