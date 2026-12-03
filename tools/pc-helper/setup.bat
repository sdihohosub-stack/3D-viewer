@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "NODE=%~dp0node\node.exe"
if not exist "%NODE%" set "NODE=node"
"%NODE%" --version >nul 2>nul || (echo Node.js를 찾지 못했습니다. & pause & exit /b 1)
"%NODE%" "%~dp0helper.js" --stop >nul 2>nul
"%NODE%" "%~dp0helper.js" --setup
if errorlevel 1 (pause & exit /b 1)
wscript "%~dp0start-helper.vbs"
echo.
echo 도우미를 시작했습니다. Windows 로그인 때 자동으로 켜집니다.
pause
