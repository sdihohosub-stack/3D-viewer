@echo off
chcp 65001 >nul
set "NODE=%~dp0node\node.exe"
if not exist "%NODE%" set "NODE=node"
"%NODE%" "%~dp0helper.js" --stop
pause
