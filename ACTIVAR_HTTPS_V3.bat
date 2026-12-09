@echo off
cd /d "%~dp0"
python -c "import cryptography" 2>nul
if errorlevel 1 (
  python -m pip install cryptography
)
python generar_cert_v3.py
pause
