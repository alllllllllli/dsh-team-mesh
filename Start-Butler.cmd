@echo off
setlocal
cd /d "%~dp0"
node src\butler\cli.js demo --open
if errorlevel 1 pause
