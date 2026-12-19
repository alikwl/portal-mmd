@echo off
cd /d "%~dp0"
python scripts\fast_update.py %*
echo.
pause
