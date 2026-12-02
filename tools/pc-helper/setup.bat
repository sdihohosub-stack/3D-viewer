@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js가 필요합니다. https://nodejs.org 에서 설치한 뒤 다시 실행해 주세요. & pause & exit /b 1)
node "%~dp0helper.js" --stop >nul 2>nul
node "%~dp0helper.js" --setup
if errorlevel 1 (pause & exit /b 1)
wscript "%~dp0start-helper.vbs"
echo.
echo 도우미를 시작했습니다. Windows 로그인 때 자동으로 켜집니다.
pause
