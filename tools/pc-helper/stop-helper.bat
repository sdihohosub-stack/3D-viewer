@echo off
chcp 65001 >nul
node "%~dp0helper.js" --stop
pause
