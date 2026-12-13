@echo off
setlocal
rem Launch Chrome or Microsoft Edge detached with loopback CDP (127.0.0.1:9222).
set "BROWSER="
if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" set "BROWSER=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if "%BROWSER%"=="" if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" set "BROWSER=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if "%BROWSER%"=="" if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" set "BROWSER=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if "%BROWSER%"=="" if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" set "BROWSER=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"

if "%BROWSER%"=="" (
  echo No Chromium or Microsoft Edge binary found 1>&2
  exit /b 1
)

set "PROFILE=%LOCALAPPDATA%\PuppyOne\browser-profile"
if "%LOCALAPPDATA%"=="" set "PROFILE=%TEMP%\puppyone-browser-profile"

start "" "%BROWSER%" --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 --no-first-run --no-default-browser-check --user-data-dir="%PROFILE%" %*
exit /b 0
