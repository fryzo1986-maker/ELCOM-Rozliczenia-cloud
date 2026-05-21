@echo off
setlocal
cd /d "%~dp0\..\app"
set ELCOM_ROZLICZENIA_HOST=127.0.0.1
set ELCOM_ROZLICZENIA_PORT=8781
start "" "http://127.0.0.1:8781"
python app.py
